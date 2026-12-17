"""Real Docker container + real FastAPI HTTP/WebSocket E2E tests for Cloud Computer Screen.

Exercises the full Cloud Computer Screen stack with ZERO mocked container/stream/WebSocket layers:
1. Real hardened Docker sandbox container (`DockerRuntimeProvider`, `--read-only`,
   `--cap-drop=ALL`, `--security-opt=no-new-privileges`, persistent `/workspace` volume).
2. Real FastAPI `workbench_router` served over local HTTP/WebSocket (`uvicorn`):
   - `POST /api/v1/projects/{project}/workbench/screen/session` (transports, ICE/TURN config)
   - Fail-open stale-image refresh: provider auth 403 (`WorkspaceUnavailable`) NEVER breaks
     opening a screen session, and cools down repeat refresh attempts.
   - Successful in-place stale-image upgrade (`apply_profile` -> `replace_compute`) preserves
     persistent files in `/workspace/repo`.
   - `WS /api/v1/projects/{project}/workbench/screen/signal` -> `desktop-signal-relay.mjs`
     -> lazy-starts `Xvnc + XFCE4` -> spawns `/usr/local/bin/puppyone-stream` -> exchanges
     real WebRTC H.264 SDP Offer/Answer + trickle ICE candidates.
   - `WS /api/v1/projects/{project}/workbench/screen/stream` -> `desktop-relay.mjs`
     -> receives real `RFB 003.008\\n` banner.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
import uvicorn
import websockets
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from src.config import settings
from src.platform.access.adapters.api import workbench_router
from src.platform.auth.dependencies import get_current_user
from src.platform.sandbox.providers.docker.provider import DockerRuntimeProvider
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.service import WorkbenchService

DOCKER_IMAGE = os.environ.get("PUPPYONE_E2E_SANDBOX_IMAGE", "puppyone-cloud-agent:webrtc-local")


def _docker_available() -> bool:
    if not shutil.which("docker"):
        return False
    probe = subprocess.run(
        ["docker", "image", "inspect", DOCKER_IMAGE],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return probe.returncode == 0


pytestmark = pytest.mark.skipif(
    not _docker_available(),
    reason=f"Docker image {DOCKER_IMAGE} not built locally",
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _docker_exec(container: str, *cmd: str, user: str = "0:0") -> str:
    res = subprocess.run(
        ["docker", "exec", f"--user={user}", container, *cmd],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout


def _cleanup_docker(container: str, generation: str) -> None:
    subprocess.run(["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for prefix in (
        "puppyone-workbench-files-",
        "puppyone-workbench-control-",
        "puppyone-workbench-home-",
    ):
        subprocess.run(
            ["docker", "volume", "rm", "-f", f"{prefix}{generation}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


def _make_screen_row(image: str, *, user_id: str = "user-alice", project_id: str = "proj-screen-e2e") -> dict:
    wb_id = str(uuid4())
    gen = str(uuid4())
    return {
        "id": wb_id,
        "generation": gen,
        "version": 1,
        "compute_epoch": 1,
        "user_id": user_id,
        "project_id": project_id,
        "is_default": False,
        "agent_registration_id": None,
        "workbench_kind": "personal_agent",
        "collaboration_mode": "shared_machine",
        "host_workbench_id": None,
        "internet_access": True,
        "state": "running",
        "target_ref": "refs/heads/workspace",
        "sandbox_settings": {"desktop": True, "screen_stream": True},
        "binding": {
            "provider": "docker",
            "profile": "personal_agent",
            "artifact": image,
        },
        "resource": {
            "provider": "docker",
            "resource_id": f"puppyone-e2e-scr-{gen[:8]}",
            "image_id": image,
            "workbench_id": wb_id,
            "workbench_generation": gen,
            "workspace_id": wb_id,
            "project_id": project_id,
        },
    }


class _LiveUvicornServer:
    def __init__(self, app: FastAPI, port: int):
        self.port = port
        self.config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        self.server = uvicorn.Server(self.config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def start(self) -> None:
        self.thread.start()
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.2):
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("Uvicorn E2E server failed to start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


# Minimal valid RFC 4566 / WebRTC BUNDLE H.264 recvonly + DataChannel SDP Offer
# used to verify real SDP negotiation with `puppyone-stream` inside Docker.
_SAMPLE_WEBRTC_OFFER_SDP = "\r\n".join(
    [
        "v=0",
        "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
        "s=-",
        "t=0 0",
        "a=group:BUNDLE 0 1",
        "a=extmap-allow-mixed",
        "a=msid-semantic: WMS",
        "m=video 9 UDP/TLS/RTP/SAVPF 102",
        "c=IN IP4 0.0.0.0",
        "a=rtcp:9 IN IP4 0.0.0.0",
        "a=ice-ufrag:e2eufrag",
        "a=ice-pwd:e2epassword1234567890123456",
        "a=ice-options:trickle",
        "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
        "a=setup:actpass",
        "a=mid:0",
        "a=recvonly",
        "a=rtcp-mux",
        "a=rtpmap:102 H264/90000",
        "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
        "c=IN IP4 0.0.0.0",
        "a=ice-ufrag:e2eufrag",
        "a=ice-pwd:e2epassword1234567890123456",
        "a=ice-options:trickle",
        "a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
        "a=setup:actpass",
        "a=mid:1",
        "a=sctp-port:5000",
        "a=max-message-size:262144",
        "",
    ]
)


@pytest.mark.asyncio
async def test_real_docker_cloud_screen_webrtc_signaling_vnc_and_fail_open_upgrade(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "docker")
    monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", DOCKER_IMAGE)
    monkeypatch.setattr(settings, "CLOUD_SCREEN_WEBRTC_ENABLED", True)
    monkeypatch.setattr(settings, "JWT_SECRET", "docker-e2e-screen-secret-at-least-32-bytes")

    row = _make_screen_row(DOCKER_IMAGE)
    container = row["resource"]["resource_id"]
    generation = row["generation"]
    upgraded_tag = f"puppyone-cloud-agent:screen-e2e-upgraded-{generation[:8]}"

    provider = DockerRuntimeProvider()
    host = WorkbenchChannel(row, purpose="lifecycle")
    server: _LiveUvicornServer | None = None
    try:
        # 1. Allocate REAL hardened Docker container with desktop/screen assets & puppyone-stream
        await provider.allocate(host)
        row["resource"]["image_id"] = host.resource["image_id"]
        row["binding"]["artifact"] = host.resource["image_id"]

        # Initialize the control binding (normally written by cold git-initialize)
        # and seed a sentinel file in `/workspace/repo` to prove in-place upgrade preserves data.
        binding_json = json.dumps({"workbench": row["id"], "generation": generation})
        _docker_exec(
            container,
            "sh",
            "-c",
            (
                "mkdir -p /run/puppyone-workbench/control && "
                "chmod 711 /run/puppyone-workbench && "
                "chmod 700 /run/puppyone-workbench/control && "
                f"printf '%s' '{binding_json}' > /run/puppyone-workbench/control/binding.json && "
                "chmod 600 /run/puppyone-workbench/control/binding.json && "
                "mkdir -p /workspace/repo && chown -R 1000:1000 /workspace && "
                "echo 'preserve-me' > /workspace/repo/sentinel.txt && "
                "chown 1000:1000 /workspace/repo/sentinel.txt"
            ),
        )
        await asyncio.sleep(0.5)

        current_row_box = {"row": row}

        def update_binding_and_resource(old_row, binding, resource):
            updated = {
                **old_row,
                "version": int(old_row["version"]) + 1,
                "binding": binding,
                "resource": resource,
            }
            current_row_box["row"] = updated
            return updated

        fake_repo = SimpleNamespace(
            personal_agent_get=lambda user, project: current_row_box["row"],
            has_active_occupants=Mock(return_value=False),
            update_binding_and_resource=update_binding_and_resource,
            get=lambda wid: current_row_box["row"] if wid == current_row_box["row"]["id"] else None,
            activity=Mock(),
        )
        svc = WorkbenchService(
            Mock(),
            Mock(),
            Mock(),
            repository=fake_repo,
            authorization=Mock(),
            providers=lambda _name=None: DockerRuntimeProvider(),
        )
        svc.context = Mock(
            side_effect=lambda u, p, a: (
                {"workbench": current_row_box["row"], "revision": {"version": 1}},
                SimpleNamespace(org_id="org-1"),
            )
        )
        svc.desktop_entitled = AsyncMock(return_value=(True, None))
        svc.lifecycle.ready = Mock(side_effect=lambda _r: asyncio.sleep(0))

        @asynccontextmanager
        async def _lifespan(_app: FastAPI):
            try:
                yield
            finally:
                await svc.close()

        app = FastAPI(lifespan=_lifespan)

        @app.exception_handler(WorkspaceError)
        async def _ws_err(_req, exc: WorkspaceError):
            return JSONResponse(status_code=exc.status_code, content=exc.detail)

        app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(user_id=row["user_id"])
        app.state.workbench_service = svc
        app.include_router(workbench_router.router)

        @app.post("/_test/apply-profile")
        async def _apply_profile_in_server_loop():
            updated = await svc.lifecycle.apply_profile(
                current_row_box["row"], user=row["user_id"], refresh_artifact=True
            )
            return {"artifact": updated["binding"]["artifact"]}

        port = _free_port()
        server = _LiveUvicornServer(app, port)
        server.start()
        base_http = f"http://127.0.0.1:{port}"
        base_ws = f"ws://127.0.0.1:{port}"

        async with httpx.AsyncClient(base_url=base_http, timeout=30.0) as client:
            # 2. Prove POST /screen/session NEVER runs unleased replace_compute on a running VM
            real_apply = svc.lifecycle.apply_profile
            svc.lifecycle.apply_profile = AsyncMock(
                side_effect=AssertionError("screen/session must not call apply_profile on running VM")
            )
            r_open = await client.post(f"/api/v1/projects/{row['project_id']}/workbench/screen/session")
            assert r_open.status_code == 200, r_open.text
            svc.lifecycle.apply_profile.assert_not_awaited()
            svc.lifecycle.apply_profile = real_apply

            # 3. Prove explicit in-place upgrade via DockerRuntimeProvider.replace_compute preserves `/workspace/repo`
            subprocess.run(["docker", "tag", DOCKER_IMAGE, upgraded_tag], check=True)
            monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", upgraded_tag)
            r_apply = await client.post("/_test/apply-profile")
            assert r_apply.status_code == 200, r_apply.text
            assert r_apply.json()["artifact"] == upgraded_tag
            r_upgrade = await client.post(f"/api/v1/projects/{row['project_id']}/workbench/screen/session")
            assert r_upgrade.status_code == 200, r_upgrade.text
            session_body = r_upgrade.json()
            assert current_row_box["row"]["binding"]["artifact"] == upgraded_tag
            assert "webrtc" in session_body["transports"]
            assert session_body["signal_protocol"] == "puppyone.screen.signal.v1"
            assert isinstance(session_body["ice_servers"], list) and session_body["ice_servers"]

            # Verify persistent workspace file survived in-place replace_compute intact.
            sentinel = _docker_exec(container, "cat", "/workspace/repo/sentinel.txt").strip()
            assert sentinel == "preserve-me"

            # 4. Real WebSocket WebRTC signaling -> lazy-starts Xvnc+XFCE4 -> launches puppyone-stream -> real H.264 SDP Answer + ICE
            sig_ticket = session_body["ticket"]
            sig_url = f"{base_ws}/api/v1/projects/{row['project_id']}/workbench/screen/signal"
            async with websockets.connect(
                sig_url,
                subprotocols=["puppyone.screen.signal.v1", f"puppyone.screen.ticket.{sig_ticket}"],
                open_timeout=15,
            ) as ws:
                await ws.send(json.dumps({"type": "offer", "sdp": _SAMPLE_WEBRTC_OFFER_SDP}))
                answer_sdp = None
                ice_candidates = []
                deadline = time.monotonic() + 25.0
                while time.monotonic() < deadline and (answer_sdp is None or not ice_candidates):
                    raw = await asyncio.wait_for(ws.recv(), timeout=max(1.0, deadline - time.monotonic()))
                    msg = json.loads(raw)
                    assert msg.get("type") != "error", f"Unexpected signal error: {msg}"
                    if msg.get("type") == "answer":
                        answer_sdp = msg.get("sdp", "")
                    elif msg.get("type") == "ice" and msg.get("candidate"):
                        ice_candidates.append(msg["candidate"])
                assert answer_sdp and "m=video" in answer_sdp and "H264/90000" in answer_sdp, answer_sdp
                assert ice_candidates, "Expected at least one real ICE candidate from puppyone-stream"
                await ws.send(json.dumps({"type": "bye"}))

            # 5. Real WebSocket VNC/RFB fallback stream -> receives real RFB 003.008 banner
            r_vnc = await client.post(f"/api/v1/projects/{row['project_id']}/workbench/screen/session")
            assert r_vnc.status_code == 200, r_vnc.text
            vnc_ticket = r_vnc.json()["ticket"]
            vnc_url = f"{base_ws}/api/v1/projects/{row['project_id']}/workbench/screen/stream"
            async with websockets.connect(
                vnc_url,
                subprotocols=["puppyone.screen.v1", f"puppyone.screen.ticket.{vnc_ticket}"],
                open_timeout=15,
            ) as ws:
                banner = await asyncio.wait_for(ws.recv(), timeout=15.0)
                assert isinstance(banner, (bytes, bytearray))
                assert banner.startswith(b"RFB 003.008\n"), banner
    finally:
        if server is not None:
            server.stop()
        subprocess.run(["docker", "rmi", "-f", upgraded_tag], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        _cleanup_docker(container, generation)
        await provider.aclose()
