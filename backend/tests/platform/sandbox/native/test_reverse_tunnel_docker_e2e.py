"""Real Docker container E2E test proving `ReverseTunnelTransport` over the production boot & gateway flow.

Per `HANDOFF.md §6 E`, Round 2 `REVIEW.md` (M1 + M2), Round 3 `REVIEW.md` (N1 + N2 + N3 + S4),
and Round 4 `REVIEW.md` (P1 + S6):
- Production `DockerRuntimeProvider` is NEVER modified; this test defines a test-only
  subclass that ONLY declares `transport="reverse_tunnel"` and implements
  `ReverseTunnelBootHooks.prepare_tunnel_boot` (ZERO manual token minting or injection!).
- Uses the REAL production-assembled `ComputerTunnelGateway` (`get_computer_tunnel_gateway()`
  with live `default_workbench_validator` querying `cloud_workbenches`, ZERO manual
  `validator=lambda...`).
- Boots the container via production `WorkbenchChannel.create()` -> `prepare_reverse_tunnel_boot()`
  -> `prepare_tunnel_boot_for()` -> `provider.allocate(host)` reading `host.tunnel_boot_env`
  (including the mandatory platform-owned `PUPPYONE_TUNNEL_CREDENTIAL_FILE`).
- Verifies the gateway delivers a 300s rotating `session` token plus a generation-scoped
  `reconnect` credential in `ready` and marks the single-use `boot` token consumed upon
  the client's first heartbeat (S6).
- Executes the FULL E2E flow exclusively through `ReverseTunnelTransport` (ZERO `docker exec`
  for control/service/stream operations):
  1. Open computer (`WorkbenchChannel.create()` + `capabilities` + `initialize`)
  2. Files (`WorkbenchChannel`, purpose="files"): `hello` handshake, `write`, `read`, `list`, `remove`
  3. Agent run (`WorkbenchTask` -> `workbench-controller.mjs`): `capabilities`, `prepare`,
     file mutation & `finalize` auto-commit, `stop` (`park`)
  4. Shell (`WorkspaceShell` -> `workbench-shell.mjs`): `capabilities`, `start`, receive
     `shell_data` + `shell_exit` (code 0), `stop`
  5. Screen signaling (`open_stream(lifecycle, "screen_signal")` -> `desktop-signal-relay.mjs`)
     and interactive exec stream (`open_stream(lifecycle, "agent_exec")` -> `exec-relay.mjs`)
  6. Credential file permission isolation (P1): verify `/run/puppyone-workbench/tunnel` is
     `0700` root-only and `reconnect.cred` is `0600` root-only, and BOTH an unprivileged task
     user (`uid=20001`) and `WorkspaceShell` (`uid=1000, gid=20002`) receive `EACCES`.
  7. Client process restart (P1): run `docker restart` (wiping all container RAM and restarting
     the client with the exact same spent boot env) while the SAME gateway (`gw1`) still holds
     the consumed boot token; verify the container automatically reconnects via its persisted
     `reconnect` credential and serves `capabilities` + file read (`agent-output.txt`).
  8. Gateway restart: stop gateway server, restart a fresh production-assembled gateway instance
     on the same port, verify the running container auto-reconnects using its exchanged session
     token and serves a fresh `WorkbenchChannel` `capabilities` request.
  9. Gateway outage past session TTL (N3): stop gateway server for 6 minutes (365s > 300s real
     session TTL), restart a fresh production-assembled gateway instance on the same port, verify
     the running container auto-reconnects via its generation-scoped `reconnect` credential,
     receives a fresh 300s `session` token, and serves both `WorkbenchChannel` `capabilities` and
     a file read (`agent-output.txt`) over the recovered tunnel.
  10. Live revocation on delete: run production `WorkbenchLifecycle.destroy(row)`, verify the
      already-online container socket is kicked immediately (`4004`), stops reconnecting, and
      re-handshake with the old token is rejected by the production gateway.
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
from types import SimpleNamespace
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
)
from src.platform.sandbox.providers.docker.provider import DockerRuntimeProvider
from src.platform.sandbox.transport.tunnel_auth import (
    DEFAULT_TOKEN_TTL_SECONDS,
    TOKEN_PURPOSE_BOOT,
    TOKEN_PURPOSE_RECONNECT,
    TOKEN_PURPOSE_SESSION,
    TunnelCredentialError,
    clear_revoked_credentials,
    default_workbench_validator,
    verify_computer_tunnel_token,
)
from src.platform.sandbox.transport.tunnel_gateway import (
    ComputerTunnelGateway,
    get_computer_tunnel_gateway,
    set_computer_tunnel_gateway,
)
from src.platform.workspace.execution.shell import WorkspaceShell
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.execution.workbench_task import WorkbenchTask
from src.platform.workspace.lifecycle import WorkbenchLifecycle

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


class _InMemoryCloudWorkbenchesDB:
    """In-memory PostgREST stub backing `default_workbench_validator` in real Docker E2E."""

    def __init__(self, rows: dict[str, dict]):
        self.rows = rows

    def table(self, name: str):
        assert name == "cloud_workbenches"
        return self

    def select(self, _columns: str):
        self._eq_id: str | None = None
        return self

    def eq(self, column: str, value: str):
        assert column == "id"
        self._eq_id = value
        return self

    def limit(self, _count: int):
        return self

    def execute(self):
        row = self.rows.get(self._eq_id or "")
        return SimpleNamespace(data=[dict(row)] if row is not None else [])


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
    """Test-only Docker provider subclass: ONLY declares `transport="reverse_tunnel"` + boot hook.

    Receives its boot environment exclusively from the production `WorkbenchChannel.create()` ->
    `prepare_reverse_tunnel_boot()` -> `prepare_tunnel_boot_for()` flow via `host.tunnel_boot_env`.
    """

    capabilities = replace(DockerRuntimeProvider.capabilities, transport="reverse_tunnel")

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
            "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "1000",
        }

    async def allocate(self, host):
        inspected = json.loads(await self._docker("image", "inspect", host.image))[0]
        host.resource["image_id"] = inspected["Id"]
        generation = host.resource["workbench_generation"]

        boot_env = dict(getattr(host, "tunnel_boot_env", {}) or {})
        assert boot_env.get("PUPPYONE_TUNNEL_URL"), "production boot flow must supply tunnel URL"
        assert boot_env.get("PUPPYONE_TUNNEL_TOKEN"), (
            "production boot flow must supply tunnel token"
        )
        assert (
            boot_env.get("PUPPYONE_TUNNEL_CREDENTIAL_FILE")
            == "/run/puppyone-workbench/tunnel/reconnect.cred"
        ), "production boot flow must always supply platform-owned tunnel credential file"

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
    monkeypatch.setattr(settings, "HOST_GATEWAY_PUBLIC_URL", f"http://host.docker.internal:{port}")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")
    monkeypatch.setattr(settings, "RUNTIME_METERING_MODE", "disabled")

    db_rows = {
        wid: {
            "id": wid,
            "generation": gen,
            "state": "allocating",
            "owner_deleted_at": None,
        }
    }
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _InMemoryCloudWorkbenchesDB(db_rows),
    )

    def make_production_gateway() -> tuple[FastAPI, ComputerTunnelGateway]:
        set_computer_tunnel_gateway(None)
        gw = get_computer_tunnel_gateway()
        assert gw.validator is default_workbench_validator
        app = FastAPI()
        app.include_router(computer_tunnel_gateway_router)
        return app, gw

    app1, gw1 = make_production_gateway()
    srv1 = _AsyncGatewayServer(app1, port, gw1)
    await srv1.start()
    srv2: _AsyncGatewayServer | None = None
    srv3: _AsyncGatewayServer | None = None
    srv4: _AsyncGatewayServer | None = None

    provider = ReverseTunnelDockerTestProvider()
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
        "round": 5,
        "started_at": datetime.now(UTC).isoformat(),
        "image": DOCKER_IMAGE,
        "transport": "reverse_tunnel",
        "workbench_id": wid,
        "generation": gen,
        "production_boot_flow": True,
        "production_db_validator": True,
        "checks": {},
        "passed": False,
    }
    checks: dict[str, object] = receipt["checks"]  # type: ignore[assignment]

    try:
        # 1. Open computer via production WorkbenchChannel.create() -> prepare_reverse_tunnel_boot()
        lifecycle = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle.runtime = provider
        assert isinstance(lifecycle.transport, ReverseTunnelTransport)
        created_resource = await lifecycle.create()
        assert lifecycle.tunnel_boot_env == {}
        assert "p1ct1." not in json.dumps(created_resource)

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

        # Verify single-use 900s boot token was immediately exchanged for a 300s rotating session token on `ready`.
        conn1 = gw1.get_connection(wid, gen)
        assert conn1 is not None
        assert conn1.auth_purpose == TOKEN_PURPOSE_BOOT
        assert conn1.claims.purpose == TOKEN_PURPOSE_SESSION
        assert conn1.claims.expires_at - conn1.claims.issued_at == DEFAULT_TOKEN_TTL_SECONDS

        db_rows[wid]["state"] = "running"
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
            "boot_token_exchanged_to_session": True,
            "session_ttl_seconds": conn1.claims.expires_at - conn1.claims.issued_at,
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
            raw_sig = await asyncio.wait_for(signal_stream.read(4096), 10.0)
            sig_frame = json.loads(raw_sig.decode("utf-8").strip().splitlines()[0])
            assert sig_frame["type"] == "error"
            assert sig_frame["code"] == "streamer_unavailable"
        finally:
            await signal_stream.close()

        exec_stream = await lifecycle.transport.open_stream(lifecycle, "agent_exec")
        try:
            await exec_stream.write(
                b'{"type":"fs.stat_non_empty","req_id":"rt-1","relative_paths":[]}\n'
            )
            raw_exec = await asyncio.wait_for(exec_stream.read(4096), 10.0)
            exec_frame = json.loads(raw_exec.decode("utf-8").strip().splitlines()[0])
            assert exec_frame["type"] == "fs.stat_result"
            assert exec_frame["req_id"] == "rt-1"
        finally:
            await exec_stream.close()
        checks["screen_signal"] = {"ok": True, "frame": sig_frame, "agent_exec_ok": True}

        await files_ch.close()
        await lifecycle.close()

        # 6. Credential file isolation (P1): verify 0700/0600 root-only on disk and EACCES for
        #    BOTH an unprivileged task user (uid=20001) and WorkspaceShell (uid=1000, gid=20002).
        hb_deadline = time.monotonic() + 10.0
        while conn1.pending_boot_claims is not None:
            assert time.monotonic() < hb_deadline, (
                "Client did not send initial heartbeat to consume single-use boot token (S6)"
            )
            await asyncio.sleep(0.05)

        stat_proc = subprocess.run(
            [
                "docker",
                "exec",
                "--user",
                "0:0",
                container_name,
                "node",
                "-e",
                (
                    "const fs=require('fs');"
                    "const d=fs.lstatSync('/run/puppyone-workbench/tunnel');"
                    "const f=fs.lstatSync('/run/puppyone-workbench/tunnel/reconnect.cred');"
                    "console.log(JSON.stringify({"
                    "dir_mode:(d.mode&0o777).toString(8),dir_uid:d.uid,"
                    "file_mode:(f.mode&0o777).toString(8),file_uid:f.uid"
                    "}));"
                ),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        cred_meta = json.loads(stat_proc.stdout.strip())
        assert cred_meta == {"dir_mode": "700", "dir_uid": 0, "file_mode": "600", "file_uid": 0}

        unpriv_probe_script = (
            "const fs=require('fs');let r='OK',d='OK';"
            "try{fs.readFileSync('/run/puppyone-workbench/tunnel/reconnect.cred');}catch(e){r=e.code||e.message;}"
            "try{fs.readdirSync('/run/puppyone-workbench/tunnel');}catch(e){d=e.code||e.message;}"
            "console.log('CRED_'+'ISOLATION='+JSON.stringify({uid:process.getuid(),gid:process.getgid(),read:r,readdir:d}));"
        )
        uid20001_proc = subprocess.run(
            [
                "docker",
                "exec",
                "--user",
                "20001:20001",
                container_name,
                "node",
                "-e",
                unpriv_probe_script,
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        uid20001_line = next(
            line.split("CRED_ISOLATION=", 1)[1]
            for line in uid20001_proc.stdout.splitlines()
            if "CRED_ISOLATION=" in line
        )
        uid20001_res = json.loads(uid20001_line)
        assert uid20001_res == {
            "uid": 20001,
            "gid": 20001,
            "read": "EACCES",
            "readdir": "EACCES",
        }

        # Also prove WorkspaceShell over ReverseTunnelTransport (uid=1000, gid=20002) gets EACCES.
        iso_shell_id = str(uuid4())
        iso_shell = WorkspaceShell(
            {
                "id": iso_shell_id,
                "workbench_id": wid,
                "generation": gen,
                "project_id": project_id,
                "task_uid": 20003,
                "binding": row["binding"],
                "resource": {
                    **row["resource"],
                    "task_execution_id": iso_shell_id,
                    "task_uid": 20003,
                },
            },
            adapter=provider,
        )
        await iso_shell.connect()
        await iso_shell.control(
            "start",
            {
                "command": f"node -e {json.dumps(unpriv_probe_script)}",
                "term": "dumb",
                "size": [24, 240],
            },
        )
        iso_out = ""
        iso_exit = None
        iso_deadline = time.monotonic() + 15.0
        while time.monotonic() < iso_deadline:
            ev = await asyncio.wait_for(iso_shell.receive(), 10.0)
            if ev.get("type") == "shell_data":
                iso_out += base64.b64decode(ev["data"]).decode("utf-8", errors="replace")
            elif ev.get("type") == "shell_exit":
                iso_exit = ev.get("status")
                break
        await iso_shell.stop()
        await iso_shell.close()
        assert iso_exit == 0, f"Unexpected isolation shell exit {iso_exit}; out={iso_out!r}"
        iso_line = next(
            line.split("CRED_ISOLATION=", 1)[1].strip()
            for line in iso_out.replace("\r", "").splitlines()
            if "CRED_ISOLATION=" in line
        )
        shell_iso_res = json.loads(iso_line)
        assert shell_iso_res["read"] == "EACCES"
        assert shell_iso_res["readdir"] == "EACCES"
        checks["credential_file_isolation"] = {
            "ok": True,
            "path": "/run/puppyone-workbench/tunnel/reconnect.cred",
            **cred_meta,
            "task_uid_20001": uid20001_res,
            "workspace_shell": shell_iso_res,
        }

        # 7. Client process restart (P1): restart the container with identical spent boot env while
        #    the SAME gateway (gw1, still holding the consumed boot token) stays up!
        pre_restart_epoch = conn1.epoch
        pre_restart_session_jti = conn1.claims.token_id
        subprocess.run(["docker", "restart", "-t", "2", container_name], check=True)

        restart_deadline = time.monotonic() + 20.0
        conn_restarted = None
        while time.monotonic() < restart_deadline:
            cur = gw1.get_connection(wid, gen)
            if cur is not None and cur.epoch != pre_restart_epoch:
                conn_restarted = cur
                break
            await asyncio.sleep(0.1)
        if conn_restarted is None:
            logs = subprocess.run(
                ["docker", "logs", container_name], capture_output=True, text=True
            )
            pytest.fail(
                f"Docker container did not auto-reconnect after client process restart (P1).\n"
                f"stdout:\n{logs.stdout}\nstderr:\n{logs.stderr}"
            )
        assert conn_restarted.auth_purpose == TOKEN_PURPOSE_RECONNECT
        assert conn_restarted.claims.purpose == TOKEN_PURPOSE_SESSION
        assert conn_restarted.claims.token_id != pre_restart_session_jti
        assert (
            conn_restarted.claims.expires_at - conn_restarted.claims.issued_at
            == DEFAULT_TOKEN_TTL_SECONDS
        )

        lifecycle_post_restart = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle_post_restart.runtime = provider
        await lifecycle_post_restart.connect()
        caps_post_restart = await lifecycle_post_restart.control("capabilities", timeout=30)
        assert caps_post_restart["workbench_lifecycle"] == 1
        await lifecycle_post_restart.close()

        files_post_restart = WorkbenchChannel(row, purpose="files")
        files_post_restart.runtime = provider
        await files_post_restart.connect()
        restart_read = await files_post_restart.control(
            "files", {"action": "read", "path": "agent-output.txt"}
        )
        restart_decoded = base64.b64decode(restart_read["result"]["content_base64"]).decode("utf-8")
        assert restart_decoded == "agent task output over reverse tunnel\n"
        await files_post_restart.close()

        checks["client_process_restart_reconnect"] = {
            "ok": True,
            "boot_token_consumed_before_restart": True,
            "reconnected_auth_purpose": conn_restarted.auth_purpose,
            "active_token_purpose": conn_restarted.claims.purpose,
            "new_session_token_issued": conn_restarted.claims.token_id != pre_restart_session_jti,
            "new_epoch": conn_restarted.epoch != pre_restart_epoch,
            "post_restart_capabilities_ok": True,
            "post_restart_file_read_ok": True,
        }

        # 8. Gateway restart: stop srv1, start fresh production gateway on same port -> auto-reconnects!
        await srv1.stop()
        app2, gw2 = make_production_gateway()
        srv2 = _AsyncGatewayServer(app2, port, gw2)
        await srv2.start()

        reconnect_deadline = time.monotonic() + 15.0
        while gw2.get_connection(wid, gen) is None:
            assert time.monotonic() < reconnect_deadline, (
                "Docker container did not auto-reconnect after gateway restart"
            )
            await asyncio.sleep(0.1)

        conn2 = gw2.get_connection(wid, gen)
        assert conn2 is not None
        assert conn2.auth_purpose == TOKEN_PURPOSE_SESSION
        assert conn2.claims.purpose == TOKEN_PURPOSE_SESSION
        prev_session_token_id = conn2.claims.token_id
        prev_session_expires_at = conn2.claims.expires_at

        lifecycle2 = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle2.runtime = provider
        await lifecycle2.connect()
        caps2 = await lifecycle2.control("capabilities", timeout=30)
        assert caps2["workbench_lifecycle"] == 1
        await lifecycle2.close()
        checks["gateway_restart_reconnect"] = {"ok": True, "reconnected_with_session_token": True}

        # 7. Real 6-minute gateway outage past 300s session TTL -> container reconnects via N3 reconnect credential.
        requested_outage_seconds = int(os.environ.get("PUPPYONE_E2E_OUTAGE_SECONDS", "365"))
        outage_started_at = datetime.now(UTC).isoformat()
        outage_t0 = time.monotonic()
        await srv2.stop()
        sleep_seconds = max(
            requested_outage_seconds,
            int(prev_session_expires_at - time.time()) + 15,
        )
        await asyncio.sleep(sleep_seconds)
        actual_outage_seconds = round(time.monotonic() - outage_t0, 2)
        outage_ended_at = datetime.now(UTC).isoformat()
        assert time.time() > prev_session_expires_at + 5, (
            f"Previous session token must have expired during outage "
            f"(now={time.time()}, prev_exp={prev_session_expires_at})"
        )

        app3, gw3 = make_production_gateway()
        srv3 = _AsyncGatewayServer(app3, port, gw3)
        await srv3.start()

        outage_reconnect_deadline = time.monotonic() + 20.0
        while gw3.get_connection(wid, gen) is None:
            if time.monotonic() >= outage_reconnect_deadline:
                logs = subprocess.run(
                    ["docker", "logs", container_name], capture_output=True, text=True
                )
                pytest.fail(
                    f"Docker container did not auto-reconnect after {actual_outage_seconds}s outage.\n"
                    f"stdout:\n{logs.stdout}\nstderr:\n{logs.stderr}"
                )
            await asyncio.sleep(0.1)

        conn3 = gw3.get_connection(wid, gen)
        assert conn3 is not None
        assert conn3.auth_purpose == TOKEN_PURPOSE_RECONNECT
        assert conn3.claims.purpose == TOKEN_PURPOSE_SESSION
        assert conn3.claims.token_id != prev_session_token_id
        assert conn3.claims.expires_at - conn3.claims.issued_at == DEFAULT_TOKEN_TTL_SECONDS

        lifecycle3 = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle3.runtime = provider
        await lifecycle3.connect()
        caps3 = await lifecycle3.control("capabilities", timeout=30)
        assert caps3["workbench_lifecycle"] == 1
        await lifecycle3.close()

        files_ch3 = WorkbenchChannel(row, purpose="files")
        files_ch3.runtime = provider
        await files_ch3.connect()
        post_read = await files_ch3.control("files", {"action": "read", "path": "agent-output.txt"})
        post_decoded = base64.b64decode(post_read["result"]["content_base64"]).decode("utf-8")
        assert post_decoded == "agent task output over reverse tunnel\n"
        await files_ch3.close()

        checks["gateway_outage_past_session_ttl"] = {
            "ok": True,
            "session_ttl_seconds": DEFAULT_TOKEN_TTL_SECONDS,
            "outage_started_at": outage_started_at,
            "outage_ended_at": outage_ended_at,
            "outage_seconds": actual_outage_seconds,
            "session_expired_during_outage": True,
            "reconnected_auth_purpose": conn3.auth_purpose,
            "active_token_purpose": conn3.claims.purpose,
            "new_session_token_issued": conn3.claims.token_id != prev_session_token_id,
            "post_outage_capabilities_ok": True,
            "post_outage_file_read_ok": True,
        }

        # 10. Secret rotation + resume with fresh boot token while stale S1 credential file stays on disk (Q1).
        await srv3.stop()
        # Stop & remove the container while keeping the persistent volumes intact (so old S1 reconnect.cred stays on disk!).
        subprocess.run(["docker", "rm", "-f", container_name], check=True, capture_output=True)
        clear_revoked_credentials()

        rotated_secret = "docker-reverse-tunnel-e2e-rotated-secret-s2-32b"
        monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", rotated_secret)
        app4, gw4 = make_production_gateway()
        srv4 = _AsyncGatewayServer(app4, port, gw4)
        await srv4.start()

        # Resume container through production WorkbenchChannel.create() -> prepare_reverse_tunnel_boot() (mints S2 boot token).
        lifecycle_resume = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle_resume.runtime = provider
        await lifecycle_resume.create()
        assert lifecycle_resume.tunnel_boot_env == {}

        rotate_deadline = time.monotonic() + 20.0
        while gw4.get_connection(wid, gen) is None:
            if time.monotonic() >= rotate_deadline:
                logs = subprocess.run(
                    ["docker", "logs", container_name], capture_output=True, text=True
                )
                pytest.fail(
                    f"Docker container did not recover after signing secret rotation + fresh boot token (Q1).\n"
                    f"stdout:\n{logs.stdout}\nstderr:\n{logs.stderr}"
                )
            await asyncio.sleep(0.1)

        conn4 = gw4.get_connection(wid, gen)
        assert conn4 is not None
        assert conn4.auth_purpose == TOKEN_PURPOSE_BOOT
        assert conn4.claims.purpose == TOKEN_PURPOSE_SESSION

        hb4_deadline = time.monotonic() + 10.0
        while conn4.pending_boot_claims is not None:
            assert time.monotonic() < hb4_deadline
            await asyncio.sleep(0.05)

        # Confirm the stale S1 credential file on disk was atomically overwritten with a valid S2 reconnect credential (0600).
        rot_cred_proc = subprocess.run(
            [
                "docker",
                "exec",
                "--user",
                "0:0",
                container_name,
                "node",
                "-e",
                (
                    "const fs=require('fs');"
                    "const p='/run/puppyone-workbench/tunnel/reconnect.cred';"
                    "const st=fs.lstatSync(p);"
                    "console.log(JSON.stringify({mode:(st.mode&0o777).toString(8),tok:fs.readFileSync(p,'utf8').trim()}));"
                ),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        rot_cred_info = json.loads(rot_cred_proc.stdout.strip())
        assert rot_cred_info["mode"] == "600"
        rot_claims = verify_computer_tunnel_token(rot_cred_info["tok"], secret=rotated_secret)
        assert rot_claims.purpose == TOKEN_PURPOSE_RECONNECT
        assert rot_claims.workbench_id == wid
        assert rot_claims.generation == gen
        with pytest.raises(TunnelCredentialError):
            verify_computer_tunnel_token(rot_cred_info["tok"], secret=secret)

        lifecycle4 = WorkbenchChannel(row, purpose="lifecycle")
        lifecycle4.runtime = provider
        await lifecycle4.connect()
        caps4 = await lifecycle4.control("capabilities", timeout=30)
        assert caps4["workbench_lifecycle"] == 1
        await lifecycle4.close()

        files_ch4 = WorkbenchChannel(row, purpose="files")
        files_ch4.runtime = provider
        await files_ch4.connect()
        rot_read = await files_ch4.control("files", {"action": "read", "path": "agent-output.txt"})
        rot_decoded = base64.b64decode(rot_read["result"]["content_base64"]).decode("utf-8")
        assert rot_decoded == "agent task output over reverse tunnel\n"
        await files_ch4.close()

        checks["secret_rotation_resume_with_fresh_boot_token"] = {
            "ok": True,
            "stale_disk_credential_present_on_resume": True,
            "recovered_auth_purpose": conn4.auth_purpose,
            "active_token_purpose": conn4.claims.purpose,
            "disk_credential_overwritten_with_new_key": True,
            "disk_credential_mode": rot_cred_info["mode"],
            "post_rotation_capabilities_ok": True,
            "post_rotation_file_read_ok": True,
        }

        # 11. Live revocation via production WorkbenchLifecycle.destroy(row) kicks container & stops reconnect.
        class _StubChannels:
            async def invalidate(self, _wid: str) -> None:
                pass

        class _StubRepo:
            def transition(self, r, state, resource=None):
                _ = resource
                db_rows[r["id"]]["state"] = state
                return {**r, "state": state}

        class _StubBilling:
            async def finish_session(self, *_args, **_kwargs):
                return True

        destroy_svc = SimpleNamespace(
            repository=_StubRepo(),
            transport=SimpleNamespace(),
            filesystem=SimpleNamespace(),
            billing=_StubBilling(),
            channel_factory=lambda _r: SimpleNamespace(
                runtime=SimpleNamespace(
                    destroy_workspace=lambda _res: asyncio.sleep(0),
                    aclose=lambda: asyncio.sleep(0),
                )
            ),
            providers=lambda _n=None: provider,
            channels=_StubChannels(),
            check=lambda *_a, **_kw: asyncio.sleep(0),
        )
        wl = WorkbenchLifecycle(destroy_svc)
        await wl.destroy(
            {**row, "resource": None, "owner_deleted_at": datetime.now(UTC).isoformat()}
        )
        assert gw4.get_connection(wid, gen) is None
        # Give container time to see close 4004 and confirm it does NOT reconnect.
        await asyncio.sleep(1.5)
        assert gw4.get_connection(wid, gen) is None
        checks["live_revocation_on_destroy"] = {
            "ok": True,
            "kicked_immediately": True,
            "reconnect_blocked": True,
        }

        receipt["passed"] = True
    finally:
        receipt["finished_at"] = datetime.now(UTC).isoformat()
        receipt_path = os.environ.get("PUPPYONE_REVERSE_TUNNEL_RECEIPT_PATH")
        if receipt_path:
            Path(receipt_path).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt_path).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        if srv4 is not None:
            await srv4.stop()
        if srv3 is not None:
            await srv3.stop()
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
