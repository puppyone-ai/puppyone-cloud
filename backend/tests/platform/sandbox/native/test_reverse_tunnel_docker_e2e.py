"""Real Docker container E2E test proving `ReverseTunnelTransport` matches `provider_exec`.

Per `HANDOFF.md §6 E`:
- Production `DockerRuntimeProvider` is NEVER modified; this test defines a test-only
  subclass declaring `transport="reverse_tunnel"` and implementing `ReverseTunnelBootHooks`.
- Launches a real hardened Docker container (`--read-only`, `--cap-drop=ALL`, persistent
  workspace/control volumes) whose `workbench-machine.mjs` dials OUT to our local
  `ComputerTunnelGateway` over `/api/v1/computers/tunnel/connect`.
- Executes the FULL E2E flow exclusively through `ReverseTunnelTransport` (ZERO `docker exec`):
  1. Open computer (`WorkbenchChannel`, purpose="lifecycle"): `capabilities` + `initialize`
  2. Files (`WorkbenchChannel`, purpose="files"): `hello` handshake, `write`, `read`, `list`, `remove`
  3. Agent run (`WorkbenchTask` -> `workbench-controller.mjs`): `capabilities`, `prepare`,
     file mutation & `finalize` auto-commit, `stop` (`park`)
  4. Shell (`WorkspaceShell` -> `workbench-shell.mjs`): `capabilities`, `start`, receive
     `shell_data` + `shell_exit` (code 0), `stop`
  5. Screen signaling (`open_stream(lifecycle, "screen_signal")` -> `desktop-signal-relay.mjs`)
     and interactive exec stream (`open_stream(lifecycle, "agent_exec")` -> `exec-relay.mjs`)
  6. Gateway restart: stop gateway server, restart a fresh gateway instance on the same port,
     verify the running container's `reverse-tunnel-client.mjs` auto-reconnects and serves
     a fresh `WorkbenchChannel` `capabilities` request.
- Writes a structured JSON receipt to `PUPPYONE_REVERSE_TUNNEL_RECEIPT_PATH` when set.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import time
from contextlib import suppress
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
import uvicorn
from fastapi import FastAPI

from src.composition.computer_tunnel_router import gateway_router as computer_tunnel_gateway_router
from src.config import settings
from src.platform.sandbox import (
    ReverseTunnelBootHooks,
    ReverseTunnelTransport,
    computer_transport,
    prepare_tunnel_boot_for,
)
from src.platform.sandbox.providers.docker.provider import DockerRuntimeProvider
from src.platform.sandbox.transport.tunnel_auth import (
    clear_revoked_credentials,
    issue_computer_tunnel_token,
)
from src.platform.sandbox.transport.tunnel_gateway import (
    ComputerTunnelGateway,
    set_computer_tunnel_gateway,
)
from src.platform.workspace.execution.shell import WorkspaceShell
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.execution.workbench_task import WorkbenchTask

DOCKER_IMAGE = os.environ.get(
    "PUPPYONE_E2E_REVERSE_TUNNEL_IMAGE", "puppyone-cloud-agent:reverse-tunnel-e2e"
)


def _docker_available() -> bool:
    if not shutil.which("docker"):
        return False
    res = subprocess.run(["docker", "info"], capture_output=True, text=True)
    return res.returncode == 0


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("0.0.0.0", 0))
        return int(s.getsockname()[1])


class _AsyncGatewayServer:
    """Runs the Cloud Computer reverse-tunnel gateway on pytest's SAME asyncio event loop."""

    def __init__(self, app: FastAPI, port: int, gw: ComputerTunnelGateway):
        self.app = app
        self.port = port
        self.gw = gw
        self.config = uvicorn.Config(app, host="0.0.0.0", port=port, log_level="error")
        self.server = uvicorn.Server(self.config)
        self.task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self.task = asyncio.create_task(self.server.serve())
        deadline = time.monotonic() + 10.0
        while not self.server.started:
            if time.monotonic() > deadline:
                raise RuntimeError("Reverse-tunnel gateway did not start in time")
            await asyncio.sleep(0.02)

    async def stop(self) -> None:
        with suppress(Exception):
            await self.gw.close_all(code=1012)
        self.server.should_exit = True
        if self.task is not None:
            try:
                await asyncio.wait_for(self.task, timeout=5.0)
            except TimeoutError:
                self.server.force_exit = True
                self.task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await self.task
            self.task = None


class ReverseTunnelDockerTestProvider(DockerRuntimeProvider):
    """Test-only Docker provider subclass overridden to `transport="reverse_tunnel"`."""

    capabilities = replace(DockerRuntimeProvider.capabilities, transport="reverse_tunnel")

    def __init__(self, *, connect_url: str, secret: str):
        self._connect_url = connect_url
        self._secret = secret

    def prepare_tunnel_boot(
        self,
        host,
        *,
        connect_url: str,
        token: str,
        workbench_id: str,
        generation: str,
    ) -> dict[str, str]:
        _ = host, workbench_id, generation
        return {
            "PUPPYONE_TUNNEL_URL": connect_url,
            "PUPPYONE_TUNNEL_TOKEN": token,
            "PUPPYONE_TUNNEL_HEARTBEAT_MS": "500",
            "PUPPYONE_TUNNEL_RECONNECT_BASE_MS": "100",
            "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "300",
        }

    async def allocate(self, host):
        inspected = json.loads(await self._docker("image", "inspect", host.image))[0]
        host.resource["image_id"] = inspected["Id"]
        workbench_id = host.resource["workbench_id"]
        generation = host.resource["workbench_generation"]
        token, _ = issue_computer_tunnel_token(
            workbench_id, generation, ttl_seconds=300, secret=self._secret
        )
        boot_env = prepare_tunnel_boot_for(
            self,
            host,
            connect_url=self._connect_url,
            token=token,
            workbench_id=workbench_id,
            generation=generation,
        )
        assert boot_env is not None

        mounts = [
            "--mount",
            "type=volume,source=puppyone-workbench-files-" + generation + ",target=/workspace",
            "--mount",
            "type=volume,source=puppyone-workbench-control-"
            + generation
            + ",target=/run/puppyone-workbench",
            "--mount",
            "type=volume,source=puppyone-workbench-home-" + generation + ",target=/home/node",
        ]
        env_args: list[str] = []
        for k, v in boot_env.items():
            env_args.extend(["--env", f"{k}={v}"])

        await self._docker(
            "create",
            "--name",
            host.resource["resource_id"],
            "--network=bridge",
            "--add-host=host.docker.internal:host-gateway",
            "--read-only",
            "--cap-drop=ALL",
            "--cap-add=SETUID",
            "--cap-add=SETGID",
            "--cap-add=KILL",
            "--cap-add=CHOWN",
            "--cap-add=DAC_OVERRIDE",
            "--cap-add=FOWNER",
            "--cap-add=LINUX_IMMUTABLE",
            "--security-opt=no-new-privileges",
            "--user=0:0",
            "--pids-limit=256",
            "--memory=768m",
            "--cpus=1",
            "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,uid=1000,gid=1000",
            "--tmpfs=/run:rw,nosuid,nodev,size=128m,uid=0,gid=0,mode=0755",
            *mounts,
            *env_args,
            "-i",
            "--entrypoint=node",
            inspected["Id"],
            "/opt/puppyone-agent/workbench-machine.mjs",
        )
        await self._docker("start", host.resource["resource_id"])
        host.attached = True

    async def running_connection(self, host):
        return host.resource["resource_id"]

    async def connect_task(self, host, resource, connection):
        host.connection = connection
        return connection


@pytest.mark.native
@pytest.mark.asyncio
async def test_docker_computer_end_to_end_over_reverse_tunnel(monkeypatch):
    require = os.environ.get("PUPPYONE_E2E_REQUIRE_DOCKER") == "1"
    if not _docker_available():
        if require:
            pytest.fail("PUPPYONE_E2E_REQUIRE_DOCKER=1 but Docker daemon is unavailable")
        pytest.skip("Docker daemon unavailable on this host")

    img_check = subprocess.run(["docker", "image", "inspect", DOCKER_IMAGE], capture_output=True)
    if img_check.returncode != 0:
        if require:
            pytest.fail(f"Required E2E image not built: {DOCKER_IMAGE}")
        pytest.skip(f"E2E image {DOCKER_IMAGE} not built locally")

    clear_revoked_credentials()
    wid = str(uuid4())
    gen = str(uuid4())
    project_id = str(uuid4())
    container_name = f"puppyone-rt-e2e-{wid[:8]}"
    secret = "docker-reverse-tunnel-e2e-secret-at-least-32-bytes"
    port = _free_port()

    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)

    def make_gateway() -> tuple[FastAPI, ComputerTunnelGateway]:
        gw = ComputerTunnelGateway(
            validator=lambda w, g: (w, g) == (wid, gen),
            secret=secret,
            heartbeat_timeout=10.0,
            idle_timeout=60.0,
        )
        set_computer_tunnel_gateway(gw)
        app = FastAPI()
        app.include_router(computer_tunnel_gateway_router)
        return app, gw

    app1, gw1 = make_gateway()
    srv1 = _AsyncGatewayServer(app1, port, gw1)
    await srv1.start()
    srv2: _AsyncGatewayServer | None = None

    connect_url = f"ws://host.docker.internal:{port}/api/v1/computers/tunnel/connect"
    provider = ReverseTunnelDockerTestProvider(connect_url=connect_url, secret=secret)
    assert isinstance(provider, ReverseTunnelBootHooks)
    assert isinstance(computer_transport(provider), ReverseTunnelTransport)

    row = {
        "id": wid,
        "generation": gen,
        "project_id": project_id,
        "is_default": True,
        "workbench_kind": "personal_agent",
        "compute_epoch": 1,
        "binding": {
            "provider": "docker",
            "profile": "personal_agent",
            "artifact": DOCKER_IMAGE,
            "api_version": "v1",
            "platform": "linux",
        },
        "resource": {
            "provider": "docker",
            "resource_id": container_name,
            "workbench_id": wid,
            "workbench_generation": gen,
            "project_id": project_id,
        },
    }

    receipt: dict[str, object] = {
        "phase": "E",
        "started_at": datetime.now(UTC).isoformat(),
        "image": DOCKER_IMAGE,
        "transport": "reverse_tunnel",
        "workbench_id": wid,
        "generation": gen,
        "checks": {},
        "passed": False,
    }
    checks: dict[str, object] = receipt["checks"]  # type: ignore[assignment]

    try:
        # 1. Open computer: allocate container, wait for outbound tunnel, run lifecycle capabilities + initialize
        lifecycle = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle.runtime = provider
        assert isinstance(lifecycle.transport, ReverseTunnelTransport)
        await provider.allocate(lifecycle)

        deadline = time.monotonic() + 20.0
        while gw1.get_connection(wid, gen) is None:
            if time.monotonic() >= deadline:
                logs = subprocess.run(
                    ["docker", "logs", container_name], capture_output=True, text=True
                )
                pytest.fail(
                    f"Docker container did not dial into reverse-tunnel gateway.\n"
                    f"stdout:\n{logs.stdout}\nstderr:\n{logs.stderr}"
                )
            await asyncio.sleep(0.1)

        await lifecycle.connect()
        caps = await lifecycle.control("capabilities", timeout=30)
        assert caps["workbench_lifecycle"] == 1
        init_res = await lifecycle.control(
            "initialize",
            {
                "object_format": "sha1",
                "project_id": project_id,
                "target_ref": "refs/heads/main",
                "base_oid": None,
            },
            timeout=30,
        )
        assert init_res["target_ref"] == "refs/heads/main"
        checks["open_computer"] = {
            "ok": True,
            "workbench_lifecycle": caps["workbench_lifecycle"],
            "target_ref": init_res["target_ref"],
        }

        # 2. Files: connect files service over ReverseTunnelTransport (hello handshake + write/read/list/remove)
        files_ch = WorkbenchChannel(row, purpose="files")
        files_ch.runtime = provider
        assert isinstance(files_ch.transport, ReverseTunnelTransport)
        await files_ch.connect()
        assert files_ch.service_receipt is not None
        assert files_ch.service_receipt["protocol"] == 1

        content_b64 = base64.b64encode(b"hello from reverse tunnel\n").decode("ascii")
        write_res = await files_ch.control(
            "files",
            {
                "action": "write",
                "path": "hello-tunnel.txt",
                "content_base64": content_b64,
                "expected_revision": None,
            },
        )
        assert write_res["result"]["size"] == len(b"hello from reverse tunnel\n")

        read_res = await files_ch.control("files", {"action": "read", "path": "hello-tunnel.txt"})
        decoded = base64.b64decode(read_res["result"]["content_base64"]).decode("utf-8")
        assert decoded == "hello from reverse tunnel\n"

        list_res = await files_ch.control("files", {"action": "list", "path": ""})
        entry_names = [e["name"] for e in list_res["result"]["entries"]]
        assert "hello-tunnel.txt" in entry_names

        rm_res = await files_ch.control("files", {"action": "remove", "path": "hello-tunnel.txt"})
        assert "error" not in rm_res
        checks["files"] = {
            "ok": True,
            "service_id": files_ch.service_receipt["service_id"],
            "entries_seen": entry_names,
        }

        # 3. Agent run: WorkbenchTask -> workbench-controller over ReverseTunnelTransport
        task_exec_id = str(uuid4())
        task_uid = 20001
        task = WorkbenchTask(
            task_exec_id,
            project_id,
            workbench_id=wid,
            generation=gen,
            task_uid=task_uid,
            provider="docker",
            image=DOCKER_IMAGE,
            artifact=DOCKER_IMAGE,
            adapter=provider,
            platform="linux",
        )
        assert isinstance(task.transport, ReverseTunnelTransport)
        task_resource = {
            **row["resource"],
            "task_execution_id": task_exec_id,
            "task_uid": task_uid,
        }
        await task.connect(task_resource, sandbox=container_name)
        await task.prepare(
            {
                "workspace": {
                    "object_format": "sha1",
                    "target_ref": "refs/heads/main",
                    "base_oid": None,
                    "readonly": False,
                }
            }
        )
        # Mutate repo via files channel and finalize commit via WorkbenchTask controller
        agent_payload = base64.b64encode(b"agent task output over reverse tunnel\n").decode("ascii")
        await files_ch.control(
            "files",
            {
                "action": "write",
                "path": "agent-output.txt",
                "content_base64": agent_payload,
                "expected_revision": None,
            },
        )
        fin_res = await task.control("finalize", "Reverse tunnel agent run commit")
        assert fin_res["automatic_commit"] is True
        assert fin_res["tip"]
        await task.stop()
        checks["agent_run"] = {"ok": True, "automatic_commit": True, "tip": fin_res["tip"]}

        # 4. Shell: WorkspaceShell -> workbench-shell over ReverseTunnelTransport
        shell_exec_id = str(uuid4())
        shell_uid = 20002
        shell_conn = {
            "id": shell_exec_id,
            "workbench_id": wid,
            "generation": gen,
            "project_id": project_id,
            "task_uid": shell_uid,
            "binding": row["binding"],
            "resource": {
                **row["resource"],
                "task_execution_id": shell_exec_id,
                "task_uid": shell_uid,
            },
        }
        shell = WorkspaceShell(shell_conn, adapter=provider)
        assert isinstance(shell.transport, ReverseTunnelTransport)
        await shell.connect()
        await shell.control(
            "start",
            {"command": "echo reverse-tunnel-shell-ok && id -g", "term": "dumb", "size": [24, 80]},
        )
        shell_out = ""
        exit_code = None
        shell_deadline = time.monotonic() + 15.0
        while time.monotonic() < shell_deadline:
            ev = await asyncio.wait_for(shell.receive(), 10.0)
            if ev.get("type") == "shell_data":
                shell_out += base64.b64decode(ev["data"]).decode("utf-8", errors="replace")
            elif ev.get("type") == "shell_exit":
                exit_code = ev.get("status")
                break
        assert exit_code == 0, f"Unexpected shell exit code {exit_code}; output={shell_out!r}"
        assert "reverse-tunnel-shell-ok" in shell_out
        assert str(shell_uid) in shell_out
        await shell.stop()
        await shell.close()
        checks["shell"] = {"ok": True, "exit_code": exit_code, "output": shell_out.strip()}

        # 5. Screen signaling (`screen_signal`) & exec (`agent_exec`) streams over ReverseTunnelTransport
        signal_stream = await lifecycle.transport.open_stream(lifecycle, "screen_signal")
        try:
            raw_sig = await asyncio.wait_for(signal_stream.reader.read(4096), 10.0)
            sig_frame = json.loads(raw_sig.decode("utf-8").strip().splitlines()[0])
            assert sig_frame["type"] == "error"
            assert sig_frame["code"] == "streamer_unavailable"
        finally:
            await signal_stream.close()

        exec_stream = await lifecycle.transport.open_stream(lifecycle, "agent_exec")
        try:
            exec_stream.writer.write(
                b'{"type":"fs.stat_non_empty","req_id":"rt-1","relative_paths":[]}\n'
            )
            await exec_stream.writer.drain()
            raw_exec = await asyncio.wait_for(exec_stream.reader.read(4096), 10.0)
            exec_frame = json.loads(raw_exec.decode("utf-8").strip().splitlines()[0])
            assert exec_frame["type"] == "fs.stat_result"
            assert exec_frame["req_id"] == "rt-1"
        finally:
            await exec_stream.close()
        checks["screen_signal"] = {"ok": True, "frame": sig_frame, "agent_exec_ok": True}

        await files_ch.close()
        await lifecycle.close()

        # 6. Gateway restart: stop srv1, start fresh srv2 on same port -> container auto-reconnects!
        await srv1.stop()
        app2, gw2 = make_gateway()
        srv2 = _AsyncGatewayServer(app2, port, gw2)
        await srv2.start()

        reconnect_deadline = time.monotonic() + 15.0
        while gw2.get_connection(wid, gen) is None:
            assert time.monotonic() < reconnect_deadline, (
                "Docker container did not auto-reconnect after gateway restart"
            )
            await asyncio.sleep(0.1)

        lifecycle2 = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle2.runtime = provider
        await lifecycle2.connect()
        caps2 = await lifecycle2.control("capabilities", timeout=30)
        assert caps2["workbench_lifecycle"] == 1
        await lifecycle2.close()
        checks["gateway_restart_reconnect"] = {"ok": True}

        receipt["passed"] = True
    finally:
        receipt["finished_at"] = datetime.now(UTC).isoformat()
        receipt_path = os.environ.get("PUPPYONE_REVERSE_TUNNEL_RECEIPT_PATH")
        if receipt_path:
            Path(receipt_path).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt_path).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        if srv2 is not None:
            await srv2.stop()
        if srv1.task is not None:
            await srv1.stop()
        set_computer_tunnel_gateway(None)
        clear_revoked_credentials()
        subprocess.run(["docker", "rm", "-f", container_name], capture_output=True)
        for prefix in (
            "puppyone-workbench-files-",
            "puppyone-workbench-control-",
            "puppyone-workbench-home-",
        ):
            subprocess.run(["docker", "volume", "rm", "-f", prefix + gen], capture_output=True)
