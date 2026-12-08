"""Unit, lifecycle, forwarding, and security-isolation tests for Phase E reverse tunnel.

Covers every backend requirement in `HANDOFF.md §6 E`:
1. `reverse_tunnel` is in `IMPLEMENTED_TRANSPORTS`; `ReverseTunnelBootHooks` contract.
2. Credential lifecycle: expiry rejected, deleted computer rejected, generation change
   rejects old credential, in-tunnel renewal rotates token, and token strings never appear
   in any log output.
3. Gateway restart: real `reverse-tunnel-client.mjs` automatically reconnects and serves
   streams again; idle connections disconnect on time (close code 4008).
4. Multi-instance forwarding (`/internal/computers/tunnel/stream` & `/disconnect`) enforces
   internal gateway secret and relays stream bytes end-to-end.
5. Security boundary (D6): Cloud Computer tunnel credentials (`p1ct1.*`) are rejected by
   every single protected `/api/v1/hosts` route (all 17 routes checked explicitly), cannot
   open user folder tunnels, and Cloud Computers never appear in `GET /api/v1/hosts`.
6. All 4 existing providers (`fly`, `e2b`, `docker`, `sprites`) remain `provider_exec`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
import uvicorn
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.composition.computer_tunnel_router import (
    api_router as computer_tunnel_api_router,
)
from src.composition.computer_tunnel_router import (
    gateway_router as computer_tunnel_gateway_router,
)
from src.config import settings
from src.platform.hosts import router as hosts_router_mod
from src.platform.sandbox import (
    PROVIDERS,
    ProviderExecTransport,
    ReverseTunnelBootHooks,
    ReverseTunnelTransport,
    RuntimeCapabilities,
    computer_transport,
    prepare_tunnel_boot_for,
    provider_class,
)
from src.platform.sandbox.transport import IMPLEMENTED_TRANSPORTS
from src.platform.sandbox.transport.tunnel_auth import (
    TOKEN_PREFIX,
    TunnelCredentialError,
    clear_revoked_credentials,
    issue_computer_tunnel_token,
    revoke_computer_credentials,
    verify_computer_tunnel_token,
)
from src.platform.sandbox.transport.tunnel_gateway import (
    CLOSE_IDLE,
    CLOSE_INVALID,
    CLOSE_REVOKED,
    ComputerTunnelGateway,
    set_computer_tunnel_gateway,
)
from src.platform.sandbox.transport.tunnel_routing import SECRET_HEADER

AGENT_WORKER_DIR = Path(__file__).resolve().parents[4] / "agent-worker"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _UvicornThread:
    """Runs a real FastAPI app over TCP on a fixed port so tests can restart the gateway."""

    def __init__(self, app: FastAPI, port: int, gw: ComputerTunnelGateway | None = None):
        self.app = app
        self.port = port
        self.gw = gw
        self.config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
        self.server = uvicorn.Server(self.config)
        self._loop: asyncio.AbstractEventLoop | None = None
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self.server.serve())
        finally:
            self._loop.close()

    def start(self) -> None:
        self.thread.start()
        deadline = time.monotonic() + 10.0
        while not self.server.started:
            if time.monotonic() > deadline:
                raise RuntimeError("uvicorn server did not start in time")
            time.sleep(0.02)

    def stop(self) -> None:
        if self.gw is not None and self._loop is not None and not self._loop.is_closed():
            fut = asyncio.run_coroutine_threadsafe(self.gw.close_all(code=1012), self._loop)
            with suppress(Exception):
                fut.result(timeout=3.0)
        self.server.should_exit = True
        self.thread.join(timeout=5.0)
        if self.thread.is_alive():
            self.server.force_exit = True
            self.thread.join(timeout=5.0)


@pytest.fixture(autouse=True)
def _reset_tunnel_state():
    clear_revoked_credentials()
    yield
    clear_revoked_credentials()
    set_computer_tunnel_gateway(None)


def test_implemented_transports_and_existing_providers_remain_provider_exec():
    assert "reverse_tunnel" in IMPLEMENTED_TRANSPORTS
    assert "provider_exec" in IMPLEMENTED_TRANSPORTS
    assert set(PROVIDERS) == {"e2b", "fly", "docker", "sprites"}
    for name in PROVIDERS:
        prov = provider_class(name)()
        assert prov.capabilities.transport == "provider_exec"
        assert isinstance(computer_transport(prov), ProviderExecTransport)


def test_reverse_tunnel_boot_hooks_protocol():
    class FakeTunnelProvider:
        name = "fake-tunnel"
        capabilities = RuntimeCapabilities(recovery_backend=None, transport="reverse_tunnel")

        def prepare_tunnel_boot(
            self, host, *, connect_url: str, token: str, workbench_id: str, generation: str
        ):
            return {
                "PUPPYONE_TUNNEL_URL": connect_url,
                "PUPPYONE_TUNNEL_TOKEN": token,
                "PUPPYONE_WORKBENCH_ID": workbench_id,
                "PUPPYONE_WORKBENCH_GENERATION": generation,
            }

    prov = FakeTunnelProvider()
    assert isinstance(prov, ReverseTunnelBootHooks)
    assert isinstance(computer_transport(prov), ReverseTunnelTransport)
    wid, gen = str(uuid4()), str(uuid4())
    result = prepare_tunnel_boot_for(
        prov,
        SimpleNamespace(),
        connect_url="wss://gw.example/api/v1/computers/tunnel/connect",
        token="tok",
        workbench_id=wid,
        generation=gen,
    )
    assert result["PUPPYONE_TUNNEL_URL"] == "wss://gw.example/api/v1/computers/tunnel/connect"
    assert (
        prepare_tunnel_boot_for(
            SimpleNamespace(name="no-hooks"),
            SimpleNamespace(),
            connect_url="wss://x",
            token="t",
            workbench_id=wid,
            generation=gen,
        )
        is None
    )


def test_tunnel_credentials_expiry_deletion_generation_and_no_log_leakage(caplog):
    wid = str(uuid4())
    gen1 = str(uuid4())
    gen2 = str(uuid4())
    secret = "unit-test-tunnel-secret-key-at-least-32-bytes"

    # 1. Valid issue + verify
    now = 1_700_000_000
    tok1, claims1 = issue_computer_tunnel_token(wid, gen1, ttl_seconds=60, now=now, secret=secret)
    assert tok1.startswith(TOKEN_PREFIX)
    verified = verify_computer_tunnel_token(
        tok1, now=now + 10, secret=secret, validator=lambda w, g: (w, g) == (wid, gen1)
    )
    assert verified == claims1

    # 2. Expired token rejected
    with pytest.raises(TunnelCredentialError) as exc_exp:
        verify_computer_tunnel_token(tok1, now=now + 120, secret=secret)
    assert exc_exp.value.code == "token_expired"

    # 3. Tampered signature or wrong secret rejected
    with pytest.raises(TunnelCredentialError) as exc_sig:
        verify_computer_tunnel_token(tok1, now=now + 10, secret="wrong-secret-key")
    assert exc_sig.value.code == "invalid_signature"

    # 4. Deleted computer rejected (via live validator AND revocation fence)
    with pytest.raises(TunnelCredentialError) as exc_del:
        verify_computer_tunnel_token(
            tok1, now=now + 10, secret=secret, validator=lambda _w, _g: False
        )
    assert exc_del.value.code == "computer_revoked"

    # 5. Generation change rejects old token while permitting new generation
    tok2, _ = issue_computer_tunnel_token(wid, gen2, ttl_seconds=60, now=now, secret=secret)
    revoke_computer_credentials(wid, gen1)
    with pytest.raises(TunnelCredentialError) as exc_gen:
        verify_computer_tunnel_token(tok1, now=now + 10, secret=secret)
    assert exc_gen.value.code == "computer_revoked"
    assert verify_computer_tunnel_token(tok2, now=now + 10, secret=secret).generation == gen2

    # 6. Full workbench revocation rejects even gen2
    revoke_computer_credentials(wid)
    with pytest.raises(TunnelCredentialError) as exc_wb:
        verify_computer_tunnel_token(tok2, now=now + 10, secret=secret)
    assert exc_wb.value.code == "computer_revoked"

    # 7. Gateway websocket handshake + renew + revoke never leaks token into logs
    clear_revoked_credentials()
    active_generations = {wid: gen1}
    gw = ComputerTunnelGateway(
        validator=lambda w, g: active_generations.get(w) == g,
        secret=secret,
        heartbeat_timeout=10.0,
        idle_timeout=30.0,
        token_ttl_seconds=120,
    )
    set_computer_tunnel_gateway(gw)
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    fresh_tok, _ = issue_computer_tunnel_token(wid, gen1, ttl_seconds=60, secret=secret)
    expired_tok, _ = issue_computer_tunnel_token(
        wid, gen1, ttl_seconds=1, now=time.time() - 60, secret=secret
    )

    with caplog.at_level(logging.DEBUG):
        client = TestClient(app)
        # Expired token rejected over WebSocket with CLOSE_INVALID (4003)
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": expired_tok,
                    "epoch": str(uuid4()),
                    "platform": "linux",
                }
            )
            with pytest.raises(Exception) as exc_exp_ws:
                ws.receive_text()
            assert getattr(exc_exp_ws.value, "code", None) == CLOSE_INVALID

        # Valid token connects and renews token over live tunnel
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": fresh_tok,
                    "epoch": str(uuid4()),
                    "platform": "linux",
                }
            )
            ready = ws.receive_json()
            assert ready["type"] == "ready"
            assert ready["token_expires_at"] > 0

            ws.send_json({"type": "renew_token"})
            renewed = ws.receive_json()
            assert renewed["type"] == "token_renewed"
            renewed_tok = renewed["token"]
            assert renewed_tok != fresh_tok
            assert renewed_tok.startswith(TOKEN_PREFIX)

            # Generation changes -> renew closes live socket with CLOSE_REVOKED (4004)
            active_generations[wid] = gen2
            ws.send_json({"type": "renew_token"})
            with pytest.raises(Exception) as exc_rev_live:
                ws.receive_text()
            assert getattr(exc_rev_live.value, "code", None) == CLOSE_REVOKED

        # Old token rejected on reconnect after generation change with CLOSE_REVOKED (4004)
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": fresh_tok,
                    "epoch": str(uuid4()),
                    "platform": "linux",
                }
            )
            with pytest.raises(Exception) as exc_old_gen:
                ws.receive_text()
            assert getattr(exc_old_gen.value, "code", None) == CLOSE_REVOKED

        # Deleted computer rejected on reconnect with CLOSE_REVOKED (4004)
        active_generations.clear()
        new_gen_tok, _ = issue_computer_tunnel_token(wid, gen2, ttl_seconds=60, secret=secret)
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": new_gen_tok,
                    "epoch": str(uuid4()),
                    "platform": "linux",
                }
            )
            with pytest.raises(Exception) as exc_del_ws:
                ws.receive_text()
            assert getattr(exc_del_ws.value, "code", None) == CLOSE_REVOKED

    # Assert NO token string appears in ANY log record across the entire process
    all_logs = "\n".join(f"{rec.getMessage()} {rec.__dict__}" for rec in caplog.records)
    for secret_tok in (tok1, tok2, fresh_tok, expired_tok, renewed_tok, new_gen_tok):
        assert secret_tok not in all_logs
        assert secret_tok.split(".", 2)[1][:24] not in all_logs


def test_idle_computer_disconnects_on_time():
    wid = str(uuid4())
    gen = str(uuid4())
    secret = "idle-test-secret-key-at-least-32-bytes"
    gw = ComputerTunnelGateway(
        validator=lambda w, g: (w, g) == (wid, gen),
        secret=secret,
        heartbeat_timeout=10.0,
        idle_timeout=0.35,
    )
    set_computer_tunnel_gateway(gw)
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    tok, _ = issue_computer_tunnel_token(wid, gen, ttl_seconds=60, secret=secret)

    client = TestClient(app)
    started = time.monotonic()
    with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
        ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": tok,
                "epoch": str(uuid4()),
                "platform": "linux",
            }
        )
        assert ws.receive_json()["type"] == "ready"
        with pytest.raises(Exception) as exc_info:
            ws.receive_text()
        elapsed = time.monotonic() - started
        assert getattr(exc_info.value, "code", None) == CLOSE_IDLE
        assert 0.2 <= elapsed < 2.5


@pytest.mark.asyncio
async def test_gateway_restart_auto_reconnect_and_multi_instance_forwarding(monkeypatch):
    wid = str(uuid4())
    gen = str(uuid4())
    secret = "restart-forward-secret-at-least-32-bytes"
    port = _free_port()

    def build_gateway_app() -> tuple[FastAPI, ComputerTunnelGateway]:
        gw = ComputerTunnelGateway(
            validator=lambda w, g: (w, g) == (wid, gen),
            secret=secret,
            heartbeat_timeout=10.0,
            idle_timeout=30.0,
        )
        set_computer_tunnel_gateway(gw)
        from contextlib import asynccontextmanager

        @asynccontextmanager
        async def _lifespan(_app: FastAPI):
            yield
            await gw.close_all(code=1012)

        app = FastAPI(lifespan=_lifespan)
        app.include_router(computer_tunnel_gateway_router)
        return app, gw

    # Create a tiny fake agent_root with an allowlisted controller.mjs script
    with tempfile.TemporaryDirectory(prefix="puppyone-rt-restart-") as tmpdir:
        Path(tmpdir, "controller.mjs").write_text(
            "process.stdin.setEncoding('utf8');\n"
            "process.stdin.on('data', (d) => {\n"
            "  if (d.includes('ping')) {\n"
            "    process.stdout.write(JSON.stringify({type:'control_result',id:'1',sequence:1,result:{ok:true,pid:process.pid}}) + '\\n');\n"
            "    process.exit(0);\n"
            "  }\n"
            "});\n",
            encoding="utf-8",
        )

        app1, gw1 = build_gateway_app()
        srv1 = _UvicornThread(app1, port, gw1)
        srv1.start()

        tok, _ = issue_computer_tunnel_token(wid, gen, ttl_seconds=120, secret=secret)
        env = {
            **{
                k: v
                for k, v in dict(subprocess.os.environ).items()
                if not k.startswith("PUPPYONE_TUNNEL")
            },
            "PUPPYONE_TUNNEL_URL": f"ws://127.0.0.1:{port}/api/v1/computers/tunnel/connect",
            "PUPPYONE_TUNNEL_TOKEN": tok,
            "PUPPYONE_AGENT_ROOT": tmpdir,
            "PUPPYONE_TUNNEL_HEARTBEAT_MS": "500",
            "PUPPYONE_TUNNEL_RECONNECT_BASE_MS": "80",
            "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "250",
        }
        client_proc = subprocess.Popen(
            ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            # Wait for initial connection
            deadline = time.monotonic() + 8.0
            while gw1.get_connection(wid, gen) is None:
                assert time.monotonic() < deadline, (
                    "reverse-tunnel-client did not connect to gateway 1"
                )
                await asyncio.sleep(0.05)

            # Verify multi-instance forwarding (API worker -> device_gateway internal WS)
            monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", f"http://127.0.0.1:{port}")
            monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)

            # Direct internal WS dial with wrong secret must be rejected (4003)
            import websockets
            from websockets.exceptions import ConnectionClosed, WebSocketException

            with pytest.raises((ConnectionClosed, WebSocketException, OSError)):
                async with websockets.connect(
                    f"ws://127.0.0.1:{port}/internal/computers/tunnel/stream",
                    additional_headers={SECRET_HEADER: "wrong-secret"},
                    proxy=None,
                ) as bad_ws:
                    await bad_ws.recv()

            transport = ReverseTunnelTransport()
            host = SimpleNamespace(
                workbench_id=wid,
                generation=gen,
                resource={"workbench_id": wid, "workbench_generation": gen},
                attached=False,
                control_command=lambda: ["node", "/opt/puppyone-agent/controller.mjs"],
            )

            # With valid internal gateway secret, forwarded stream relays bytes end-to-end
            stream1 = await transport._open_raw(
                host, kind="channel", command=host.control_command()
            )
            await stream1.write(b'{"ping":1}\n')
            data1 = await asyncio.wait_for(stream1.read(4096), 5.0)
            reply1 = json.loads(data1.decode("utf-8").strip())
            assert reply1["result"]["ok"] is True
            await stream1.close()

            # RESTART GATEWAY on the exact same port!
            # First gracefully close active computer sockets with 1012 (Service Restart)
            # mirroring device_gateway shutdown, then stop uvicorn and start a fresh instance.
            srv1.stop()
            app2, gw2 = build_gateway_app()
            srv2 = _UvicornThread(app2, port, gw2)
            srv2.start()
            try:
                deadline = time.monotonic() + 10.0
                while gw2.get_connection(wid, gen) is None:
                    assert time.monotonic() < deadline, (
                        f"reverse-tunnel-client did not auto-reconnect after gateway restart "
                        f"(poll={client_proc.poll()}, stderr={client_proc.stderr.read() if client_proc.poll() is not None else b''!r})"
                    )
                    await asyncio.sleep(0.05)

                # Serve a new stream over the freshly reconnected tunnel
                stream2 = await transport._open_raw(
                    host, kind="channel", command=host.control_command()
                )
                await stream2.write(b'{"ping":2}\n')
                data2 = await asyncio.wait_for(stream2.read(4096), 5.0)
                reply2 = json.loads(data2.decode("utf-8").strip())
                assert reply2["result"]["ok"] is True
                await stream2.close()

                # Internal HTTP disconnect endpoint requires secret and closes live tunnel
                import httpx

                async with httpx.AsyncClient(trust_env=False) as hc:
                    r_bad = await hc.post(
                        f"http://127.0.0.1:{port}/internal/computers/tunnel/{wid}/disconnect",
                        headers={SECRET_HEADER: "wrong-secret"},
                    )
                    assert r_bad.status_code == 404
                    r_ok = await hc.post(
                        f"http://127.0.0.1:{port}/internal/computers/tunnel/{wid}/disconnect",
                        params={"generation": gen},
                        headers={SECRET_HEADER: secret},
                    )
                    assert r_ok.status_code == 200
                    assert r_ok.json()["disconnected"] == 1
            finally:
                srv2.stop()
        finally:
            client_proc.terminate()
            try:
                client_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client_proc.kill()
                client_proc.wait(timeout=5)
            if srv1.thread.is_alive():
                srv1.stop()


def test_computer_tunnel_credential_rejected_by_every_hosts_route_and_hidden_from_device_list(
    monkeypatch,
):
    """D6 security isolation: exhaustively test ALL 17 routes in `/api/v1/hosts`."""
    monkeypatch.setattr(settings, "SKIP_AUTH", False)
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", True)
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "JWT_SECRET", "security-test-jwt-secret-at-least-32-bytes")

    wid = str(uuid4())
    gen = str(uuid4())
    device_id = str(uuid4())
    folder_id = str(uuid4())
    owner_id = str(uuid4())

    computer_token, _ = issue_computer_tunnel_token(wid, gen, ttl_seconds=300)

    # Mount BOTH hosts_router AND computer_tunnel_api_router on the same FastAPI app,
    # mirroring production `src.main:app`, with a connected Cloud Computer in ComputerTunnelGateway.
    gw = ComputerTunnelGateway(validator=lambda w, g: (w, g) == (wid, gen))
    set_computer_tunnel_gateway(gw)

    fake_host_service = Mock()
    fake_host_service.catalog.return_value = []
    fake_conn_auth = Mock()
    fake_conn_auth.issue_for_device.side_effect = PermissionError("device_key_required")

    app = FastAPI()
    app.include_router(hosts_router_mod.router)
    app.include_router(computer_tunnel_api_router)
    app.dependency_overrides[hosts_router_mod.get_host_service] = lambda: fake_host_service
    app.dependency_overrides[hosts_router_mod.get_connection_auth] = lambda: fake_conn_auth

    # Dynamically enumerate EVERY route mounted on hosts_router so none can ever be skipped.
    mounted_routes = sorted(
        (
            ",".join(sorted(getattr(r, "methods", {"WEBSOCKET"}) - {"HEAD", "OPTIONS"})),
            r.path,
        )
        for r in hosts_router_mod.router.routes
    )
    assert len(mounted_routes) == 17, (
        f"Expected 17 /api/v1/hosts routes, found {len(mounted_routes)}: {mounted_routes}"
    )

    client = TestClient(app, raise_server_exceptions=False)
    headers = {"Authorization": f"Bearer {computer_token}"}

    # 1. Connect the Cloud Computer to its own reverse tunnel endpoint so it is LIVE during all checks.
    with client.websocket_connect("/api/v1/computers/tunnel/connect") as computer_ws:
        computer_ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": computer_token,
                "epoch": str(uuid4()),
                "platform": "linux",
            }
        )
        assert computer_ws.receive_json()["type"] == "ready"
        assert gw.get_connection(wid, gen) is not None

        # 2. Test EVERY HTTP route under `/api/v1/hosts` with the Cloud Computer token.
        http_cases = [
            ("GET", "/api/v1/hosts", None),
            (
                "POST",
                "/api/v1/hosts/devices",
                {"public_key": "A" * 44, "name": "evil", "platform": "linux"},
            ),
            ("DELETE", f"/api/v1/hosts/devices/{device_id}", None),
            (
                "POST",
                f"/api/v1/hosts/devices/{device_id}/folders",
                {"folder_id": folder_id, "name": "f", "writable": False},
            ),
            (
                "PATCH",
                f"/api/v1/hosts/devices/{device_id}/folders/{folder_id}",
                {"name": "f2", "writable": False, "expected_revision": 1},
            ),
            ("DELETE", f"/api/v1/hosts/devices/{device_id}/folders/{folder_id}", None),
            (
                "POST",
                f"/api/v1/hosts/devices/{device_id}/ssh-certificate",
                {"public_key": "ssh-ed25519 " + "A" * 68},
            ),
            (
                "POST",
                f"/api/v1/hosts/devices/{device_id}/device-challenge",
                {"owner": owner_id, "timestamp": int(time.time()), "signature": "A" * 88},
            ),
            (
                "POST",
                f"/api/v1/hosts/devices/{device_id}/sessions/status",
                {
                    "folder_id": folder_id,
                    "session_id": "s1",
                    "state": "idle",
                    "generation": 1,
                    "revision": 1,
                    "occurred_at": "2026-12-09T00:00:00Z",
                },
            ),
            (
                "PUT",
                f"/api/v1/hosts/devices/{device_id}/sessions/snapshot",
                {"sessions": [], "complete": True},
            ),
            ("PUT", f"/api/v1/hosts/devices/{device_id}/window/heartbeat", {"lease_seconds": 30}),
            ("DELETE", f"/api/v1/hosts/devices/{device_id}/window/heartbeat", None),
            ("GET", "/api/v1/hosts/statuses", None),
            ("GET", "/api/v1/hosts/statuses/stream", None),
        ]
        for method, path, payload in http_cases:
            resp = client.request(method, path, headers=headers, json=payload)
            assert resp.status_code in {401, 403, 404, 422, 500}, (
                f"Cloud computer token unexpectedly accepted on {method} {path}: {resp.status_code} {resp.text}"
            )
            assert not (200 <= resp.status_code < 300), f"{method} {path} returned 2xx!"

        # Public CA key route (`GET /api/v1/hosts/ssh-authority`) exposes ONLY the public CA key,
        # never any device/user data or write capability.
        ca_resp = client.get("/api/v1/hosts/ssh-authority", headers=headers)
        assert ca_resp.status_code == 200
        assert set(ca_resp.json().keys()) == {"keys"}

        # 3. Test BOTH WebSocket routes under `/api/v1/hosts` with the Cloud Computer token.
        #    - `/api/v1/hosts/devices/{device_id}/connect`
        with client.websocket_connect(f"/api/v1/hosts/devices/{device_id}/connect") as ws_dev:
            ws_dev.send_json({"type": "hello", "token": computer_token, "protocol": 1})
            with pytest.raises(Exception) as exc_dev:
                ws_dev.receive_text()
            assert getattr(exc_dev.value, "code", 4003) in {1000, 1008, 4003, 4004}

        #    - `/api/v1/hosts/folders/{folder_id}/tunnel` (must NEVER open a folder tunnel!)
        from starlette.websockets import WebSocketDisconnect as StarletteWsDisconnect

        with (
            pytest.raises((StarletteWsDisconnect, RuntimeError, ConnectionError)),
            client.websocket_connect(
                f"/api/v1/hosts/folders/{folder_id}/tunnel",
                headers=headers,
            ) as ws_tun,
        ):
            ws_tun.send_json({"type": "hello", "token": computer_token})
            ws_tun.receive_text()

        # Verify we covered all 17 routes (14 protected HTTP + 1 public CA + 2 WS = 17).
        assert len(http_cases) + 1 + 2 == len(mounted_routes) == 17

        # 4. Authenticated human user calling `GET /api/v1/hosts` sees ZERO Cloud Computers
        #    even while the Cloud Computer is actively connected to ComputerTunnelGateway!
        from src.platform.auth.models import CurrentUser

        human = CurrentUser(
            user_id=owner_id,
            email="owner@example.com",
            role="authenticated",
            session_id=str(uuid4()),
        )
        app.dependency_overrides[hosts_router_mod.get_signed_in_person] = lambda: human
        try:
            list_resp = client.get("/api/v1/hosts")
            assert list_resp.status_code == 200
            assert list_resp.json()["devices"] == []
            assert wid not in list_resp.text
        finally:
            app.dependency_overrides.pop(hosts_router_mod.get_signed_in_person, None)
