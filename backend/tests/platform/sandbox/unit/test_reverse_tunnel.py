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
6. All five existing providers remain `provider_exec`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import signal
import socket
import stat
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

from src.composition import device_gateway as composed_device_gateway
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
    WorkerLost,
    computer_transport,
    prepare_reverse_tunnel_boot,
    prepare_tunnel_boot_for,
    provider_class,
)
from src.platform.sandbox.transport import (
    ALLOWED_LIVE_WORKBENCH_STATES,
    BOOT_TOKEN_TTL_SECONDS,
    IMPLEMENTED_TRANSPORTS,
    RECONNECT_TOKEN_TTL_SECONDS,
    TOKEN_PURPOSE_BOOT,
    TOKEN_PURPOSE_RECONNECT,
    TOKEN_PURPOSE_SESSION,
    TUNNEL_CREDENTIAL_FILE_ENV,
    publish_computer_revocation,
)
from src.platform.sandbox.transport.tunnel_auth import (
    DEFAULT_TOKEN_TTL_SECONDS,
    TOKEN_PREFIX,
    TunnelCredentialError,
    clear_revoked_credentials,
    default_workbench_validator,
    is_boot_token_consumed,
    issue_computer_tunnel_token,
    revoke_computer_credentials,
    verify_computer_tunnel_token,
)
from src.platform.sandbox.transport.tunnel_gateway import (
    CLOSE_IDLE,
    CLOSE_INVALID,
    CLOSE_REVOKED,
    ComputerTunnelGateway,
    get_computer_tunnel_gateway,
    set_computer_tunnel_gateway,
)
from src.platform.sandbox.transport.tunnel_routing import SECRET_HEADER
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.lifecycle import WorkbenchLifecycle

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
    assert set(PROVIDERS) == {"e2b", "microvm", "docker", "sprites_v1", "sprites_v2", "aliyun_ecs"}
    for name in set(PROVIDERS) - {"aliyun_ecs"}:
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
    """D6 security isolation: exhaustively test all routes in `/api/v1/hosts`."""
    from tests.platform.hosts.push_support import PATH as mobile_push_path
    from tests.platform.hosts.push_support import signed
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

    # The Cloud knows no enrollment code but the ones it issued.
    class _Denied(Exception):
        code = "42501"

    fake_records = Mock()
    fake_records.command.side_effect = _Denied()
    from src.platform.hosts import device_requests

    app.dependency_overrides[device_requests.get_repository] = lambda: fake_records

    # Dynamically enumerate EVERY route mounted on hosts_router so none can ever be skipped.
    mounted_routes = sorted(
        (
            ",".join(sorted(getattr(r, "methods", {"WEBSOCKET"}) - {"HEAD", "OPTIONS"})),
            r.path,
        )
        for r in hosts_router_mod.router.routes
    )
    assert len(mounted_routes) == 42, (
        f"Expected 42 /api/v1/hosts routes, found {len(mounted_routes)}: {mounted_routes}"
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
        records = f"/api/v1/hosts/devices/{device_id}/chat-records"
        access_path = f"/api/v1/hosts/devices/{device_id}/access/pause"
        http_cases = [
            ("POST", access_path, None),
            ("GET", "/api/v1/hosts", None),
            ("GET", "/api/v1/hosts/clients", None),
            ("POST", "/api/v1/hosts/clients", {"public_key": "A" * 44, "name": "Phone", "platform": "ios",
                                              "timestamp": int(time.time()), "signature": "A" * 88}),
            ("DELETE", f"/api/v1/hosts/clients/{device_id}", None),
            ("PUT", mobile_push_path, signed(owner=owner_id)),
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
            # A cloud computer's chat records answer only its own device key, never a token.
            ("PUT", f"{records}/sessions/s1", {"id": "s1"}),
            ("PATCH", f"{records}/sessions/s1", {"title": "t"}),
            ("POST", f"{records}/sessions/s1/events", {"start_sequence": 1, "events": []}),
            ("GET", f"{records}/sessions/s1", None),
            ("GET", f"{records}/sessions/s1/events", None),
            ("GET", f"{records}/sessions", None),
            ("GET", f"{records}/provider-sessions/codex/native", None),
            ("POST", f"{records}/sessions/s1/archive", {"archived_at": "2026-12-10T00:00:00Z"}),
            ("POST", f"{records}/sessions/s1/delete", {"deleted_at": "2026-12-10T00:00:00Z"}),
            ("DELETE", f"{records}/sessions/s1", None),
            # A cloud computer's Host asks for its model token with its device key only.
            ("POST", f"/api/v1/hosts/devices/{device_id}/model-token", None),
            # A new cloud computer's Host enrolls with its one-time code, never a token.
            (
                "POST",
                "/api/v1/hosts/devices/enroll",
                {"code": "A" * 43, "public_key": "A" * 43 + "=", "name": "evil",
                 "folder_id": folder_id, "folder_name": "workspace"},
            ),
            # A cloud computer's Host publishes to Git with its device key only.
            ("POST", f"/api/v1/hosts/devices/{device_id}/publish", {}),
            ("POST", f"/api/v1/hosts/devices/{device_id}/attachments", {}),
            ("POST", f"/api/v1/hosts/guests/{device_id}/enrollment", None),
            # Owner-only read-only chat history routes (step 17g) require a human sign-in.
            ("GET", f"/api/v1/hosts/devices/{device_id}/chat-history/sessions", None),
            ("GET", f"/api/v1/hosts/devices/{device_id}/chat-history/sessions/s1/events", None),
        ]
        for method, path, payload in http_cases:
            resp = client.request(method, path, headers=headers, json=payload)
            if path in {mobile_push_path, access_path} or path.startswith("/api/v1/hosts/clients"):
                assert resp.status_code in {401, 403}, (method, path, resp.status_code)
            if "/chat-records/" in path:
                assert resp.status_code in {401, 422}, (method, path, resp.status_code, resp.text)
            assert resp.status_code in {401, 403, 404, 422, 500}, (
                f"Cloud computer token unexpectedly accepted on {method} {path}: {resp.status_code} {resp.text}"
            )
            assert not (200 <= resp.status_code < 300), f"{method} {path} returned 2xx!"

        # Public CA key route (`GET /api/v1/hosts/ssh-authority`) exposes ONLY the public CA key,
        # never any device/user data or write capability.
        ca_resp = client.get("/api/v1/hosts/ssh-authority", headers=headers)
        assert ca_resp.status_code == 200
        assert set(ca_resp.json().keys()) == {"keys"}

        # 3. Exercise every Host WebSocket with the Cloud Computer token.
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

        # A live VM's tunnel credential cannot authorize any personal device socket.
        for endpoint in ("screen", "tunnel", "apps"):
            with (
                pytest.raises(StarletteWsDisconnect) as denied,
                client.websocket_connect(f"/api/v1/hosts/devices/{device_id}/{endpoint}", headers=headers),
            ):
                pytest.fail(f"A computer tunnel credential opened a personal device {endpoint}")
            assert denied.value.code == 1008

        # 36 protected HTTP routes, one public CA endpoint and five WebSockets.
        assert len(http_cases) + 1 + 5 == len(mounted_routes) == 42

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


class _FakeCloudWorkbenchesDB:
    """In-memory PostgREST stub matching `cloud_workbenches` queries in `default_workbench_validator`."""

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


def test_missing_signing_secret_raises_runtime_error(monkeypatch):
    """S1: never fall back to any hardcoded signing key when all three secrets are unset."""
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", "")
    monkeypatch.setattr(settings, "INTERNAL_API_SECRET", "")
    monkeypatch.setattr(settings, "JWT_SECRET", "")
    wid, gen = str(uuid4()), str(uuid4())

    with pytest.raises(RuntimeError, match="Computer tunnel signing secret is not configured"):
        issue_computer_tunnel_token(wid, gen)

    with pytest.raises(RuntimeError, match="Computer tunnel signing secret is not configured"):
        verify_computer_tunnel_token("p1ct1.e30.AAAA")


@pytest.mark.asyncio
async def test_production_assembled_gateway_enforces_live_db_and_revocation(monkeypatch):
    """M1: prove all 4 revocation guarantees on the REAL production-assembled gateway (zero manual validator)."""
    import websockets
    from websockets.exceptions import ConnectionClosed

    secret = "prod-assembled-gateway-m1-secret-at-least-32-bytes"
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")
    monkeypatch.setattr(settings, "RUNTIME_METERING_MODE", "disabled")

    wid1, gen1_a, gen1_b = str(uuid4()), str(uuid4()), str(uuid4())
    wid2, gen2_a, gen2_b = str(uuid4()), str(uuid4()), str(uuid4())
    wid3, gen3 = str(uuid4()), str(uuid4())

    db_rows: dict[str, dict] = {
        wid1: {"id": wid1, "generation": gen1_a, "state": "running", "owner_deleted_at": None},
        wid2: {"id": wid2, "generation": gen2_a, "state": "running", "owner_deleted_at": None},
        wid3: {"id": wid3, "generation": gen3, "state": "running", "owner_deleted_at": None},
    }
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    # Reset singleton and verify production assembly wires default_workbench_validator automatically.
    set_computer_tunnel_gateway(None)
    gw = get_computer_tunnel_gateway()
    assert gw.validator is default_workbench_validator

    port = _free_port()
    srv = _UvicornThread(composed_device_gateway.app, port, gw)
    srv.start()
    ws_url = f"ws://127.0.0.1:{port}/api/v1/computers/tunnel/connect"

    async def dial_and_recv(token: str):
        ws = await websockets.connect(ws_url, proxy=None)
        await ws.send(
            json.dumps(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": token,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
        )
        return ws

    try:
        # (1) Deleted / retired / owner_deleted_at computer rejected at handshake on production gateway.
        tok3, _ = issue_computer_tunnel_token(wid3, gen3, ttl_seconds=300)
        db_rows[wid3]["state"] = "retired"
        ws_ret = await dial_and_recv(tok3)
        try:
            with pytest.raises(ConnectionClosed) as exc_ret:
                await ws_ret.recv()
            assert exc_ret.value.code == CLOSE_REVOKED
        finally:
            await ws_ret.close()

        db_rows[wid3]["state"] = "running"
        db_rows[wid3]["owner_deleted_at"] = "2026-12-09T12:00:00Z"
        ws_owner_del = await dial_and_recv(tok3)
        try:
            with pytest.raises(ConnectionClosed) as exc_owner_del:
                await ws_owner_del.recv()
            assert exc_owner_del.value.code == CLOSE_REVOKED
        finally:
            await ws_owner_del.close()

        del db_rows[wid3]
        ws_del = await dial_and_recv(tok3)
        try:
            with pytest.raises(ConnectionClosed) as exc_del:
                await ws_del.recv()
            assert exc_del.value.code == CLOSE_REVOKED
        finally:
            await ws_del.close()

        # (2) Generation change rejects old token at handshake while accepting new generation.
        tok1_old, _ = issue_computer_tunnel_token(wid1, gen1_a, ttl_seconds=300)
        tok1_new, _ = issue_computer_tunnel_token(wid1, gen1_b, ttl_seconds=300)
        db_rows[wid1]["generation"] = gen1_b

        ws_old_gen = await dial_and_recv(tok1_old)
        try:
            with pytest.raises(ConnectionClosed) as exc_old:
                await ws_old_gen.recv()
            assert exc_old.value.code == CLOSE_REVOKED
        finally:
            await ws_old_gen.close()

        # (3) Online connection is kicked immediately when WorkbenchLifecycle.destroy(row) runs!
        ws_live = await dial_and_recv(tok1_new)
        try:
            ready1 = json.loads(await ws_live.recv())
            assert ready1["type"] == "ready"
            assert gw.get_connection(wid1, gen1_b) is not None

            # Run real WorkbenchLifecycle.destroy(row) — triggers publish_computer_revocation.
            class _MockChannels:
                async def invalidate(self, _wid: str) -> None:
                    pass

            class _MockRepo:
                def transition(self, row, state, resource=None):
                    _ = resource
                    db_rows[row["id"]]["state"] = state
                    return {**row, "state": state}

            class _MockBilling:
                async def finish_session(self, *_args, **_kwargs):
                    return True

            svc = SimpleNamespace(
                repository=_MockRepo(),
                transport=SimpleNamespace(),
                filesystem=SimpleNamespace(),
                billing=_MockBilling(),
                channel_factory=lambda _row: SimpleNamespace(
                    runtime=SimpleNamespace(
                        destroy_workspace=lambda _res: asyncio.sleep(0),
                        aclose=lambda: asyncio.sleep(0),
                    )
                ),
                providers=lambda _name=None: None,
                channels=_MockChannels(),
                check=lambda *_a, **_kw: asyncio.sleep(0),
            )
            lifecycle = WorkbenchLifecycle(svc)
            await lifecycle.destroy(
                {
                    "id": wid1,
                    "generation": gen1_b,
                    "compute_epoch": 1,
                    "resource": None,
                    "owner_deleted_at": "2026-12-09T12:00:00Z",
                }
            )
            with pytest.raises(ConnectionClosed) as exc_kick:
                await asyncio.wait_for(ws_live.recv(), timeout=3.0)
            assert exc_kick.value.code == CLOSE_REVOKED
            assert gw.get_connection(wid1, gen1_b) is None
        finally:
            await ws_live.close()

        # (4) renew_token on an already-connected socket is rejected by live DB validation
        #     even without a local revocation broadcast (e.g., DB updated by another replica).
        tok2_a, _ = issue_computer_tunnel_token(wid2, gen2_a, ttl_seconds=300)
        ws_renew = await dial_and_recv(tok2_a)
        try:
            ready2 = json.loads(await ws_renew.recv())
            assert ready2["type"] == "ready"

            # Succeeds while DB still matches (wid2, gen2_a).
            await ws_renew.send(json.dumps({"type": "renew_token"}))
            renewed = json.loads(await ws_renew.recv())
            assert renewed["type"] == "token_renewed"

            # Now generation changes directly in cloud_workbenches -> renew_token MUST reject with 4004!
            db_rows[wid2]["generation"] = gen2_b
            await ws_renew.send(json.dumps({"type": "renew_token"}))
            with pytest.raises(ConnectionClosed) as exc_ren_gen:
                await asyncio.wait_for(ws_renew.recv(), timeout=3.0)
            assert exc_ren_gen.value.code == CLOSE_REVOKED
        finally:
            await ws_renew.close()

        # Also verify renew_token rejects when DB row is deleted while socket is live.
        tok2_b, _ = issue_computer_tunnel_token(wid2, gen2_b, ttl_seconds=300)
        ws_renew_del = await dial_and_recv(tok2_b)
        try:
            ready2b = json.loads(await ws_renew_del.recv())
            assert ready2b["type"] == "ready"
            del db_rows[wid2]
            await ws_renew_del.send(json.dumps({"type": "renew_token"}))
            with pytest.raises(ConnectionClosed) as exc_ren_del:
                await asyncio.wait_for(ws_renew_del.recv(), timeout=3.0)
            assert exc_ren_del.value.code == CLOSE_REVOKED
        finally:
            await ws_renew_del.close()
    finally:
        srv.stop()


@pytest.mark.asyncio
async def test_lifecycle_boot_flow_mints_boot_token_and_exchanges_on_ready(monkeypatch, caplog):
    """M2: allocate / resume / recreate mint 900s boot token -> prepare_tunnel_boot_for -> 300s session swap."""
    secret = "m2-boot-lifecycle-secret-at-least-32-bytes"
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)
    monkeypatch.setattr(settings, "HOST_GATEWAY_PUBLIC_URL", "https://gw.puppyone.example")
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")

    wid, gen, project_id = str(uuid4()), str(uuid4()), str(uuid4())
    db_rows = {wid: {"id": wid, "generation": gen, "state": "allocating", "owner_deleted_at": None}}
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    seen_calls: list[tuple[str, dict[str, str]]] = []

    class _FakeReverseTunnelProvider:
        name = "fake_win_rt"
        capabilities = RuntimeCapabilities(
            recovery_backend=None,
            transport="reverse_tunnel",
            platforms=frozenset({"windows"}),
        )

        def prepare_tunnel_boot(
            self, _host, *, connect_url: str, token: str, workbench_id: str, generation: str
        ):
            return {
                "PUPPYONE_TUNNEL_URL": connect_url,
                "PUPPYONE_TUNNEL_TOKEN": token,
                "PUPPYONE_WORKBENCH_ID": workbench_id,
                "PUPPYONE_WORKBENCH_GENERATION": generation,
            }

        async def allocate(self, host):
            seen_calls.append(("allocate", dict(host.tunnel_boot_env)))
            host.resource["resource_id"] = "vm-1"

        async def resume(self, host):
            seen_calls.append(("resume", dict(host.tunnel_boot_env)))
            if len([c for c in seen_calls if c[0] == "resume"]) == 2:
                raise WorkerLost("compute disappeared")

        async def recreate(self, host):
            seen_calls.append(("recreate", dict(host.tunnel_boot_env)))
            host.resource["resource_id"] = "vm-2"

        async def aclose(self):
            pass

    provider = _FakeReverseTunnelProvider()
    row = {
        "id": wid,
        "generation": gen,
        "project_id": project_id,
        "user_id": str(uuid4()),
        "is_default": True,
        "workbench_kind": "personal_agent",
        "compute_epoch": 1,
        "state": "allocating",
        "binding": {
            "provider": "docker",
            "profile": "personal_agent",
            "artifact": "win-image-v1",
            "api_version": "v1",
            "platform": "windows",
        },
        "resource": {
            "provider": "docker",
            "workbench_id": wid,
            "workbench_generation": gen,
        },
    }

    # (a) WorkbenchChannel.create() -> automatically mints 900s boot token + calls prepare_tunnel_boot
    with caplog.at_level(logging.DEBUG):
        channel = WorkbenchChannel(row, purpose="lifecycle")
        channel.runtime = provider
        res = await channel.create()
        assert channel.tunnel_boot_env == {}  # Cleared immediately after allocate()
        assert "PUPPYONE_TUNNEL_TOKEN" not in json.dumps(res)
        assert "p1ct1." not in json.dumps(res)

    assert len(seen_calls) == 1
    op, boot_env = seen_calls[0]
    assert op == "allocate"
    assert (
        boot_env["PUPPYONE_TUNNEL_URL"]
        == "wss://gw.puppyone.example/api/v1/computers/tunnel/connect"
    )
    # P1: prepare_reverse_tunnel_boot ALWAYS injects the platform-owned credential file path,
    # even though _FakeReverseTunnelProvider.prepare_tunnel_boot did not supply it.
    assert (
        boot_env[TUNNEL_CREDENTIAL_FILE_ENV]
        == "C:\\ProgramData\\PuppyOne\\run\\tunnel\\reconnect.cred"
    )
    linux_row = {**row, "binding": {**row["binding"], "platform": "linux"}}
    linux_channel = WorkbenchChannel(linux_row, purpose="lifecycle")
    linux_channel.runtime = provider
    linux_boot_env = prepare_reverse_tunnel_boot(provider, linux_channel)
    assert linux_boot_env is not None
    assert (
        linux_boot_env[TUNNEL_CREDENTIAL_FILE_ENV]
        == "/run/puppyone-workbench/tunnel/reconnect.cred"
    )
    linux_channel.tunnel_boot_env = {}

    boot_tok = boot_env["PUPPYONE_TUNNEL_TOKEN"]
    boot_claims = verify_computer_tunnel_token(boot_tok, secret=secret)
    assert boot_claims.purpose == TOKEN_PURPOSE_BOOT
    assert boot_claims.expires_at - boot_claims.issued_at == BOOT_TOKEN_TTL_SECONDS == 900
    assert boot_claims.workbench_id == wid
    assert boot_claims.generation == gen

    # (b) WorkbenchLifecycle._resume_or_upgrade() -> resume, then WorkerLost -> _recreate()
    class _StubRepo:
        def transition(self, r, state, resource=None):
            return {
                **r,
                "state": state,
                "resource": resource if resource is not None else r["resource"],
            }

    svc = SimpleNamespace(
        repository=_StubRepo(),
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        channel_factory=lambda _r: channel,
        providers=lambda _n=None: provider,
        channels=SimpleNamespace(),
        check=lambda *_a, **_kw: asyncio.sleep(0),
    )
    lifecycle = WorkbenchLifecycle(svc)
    await lifecycle._resume_or_upgrade(row, channel)  # succeeds via resume
    await lifecycle._resume_or_upgrade(row, channel)  # WorkerLost -> _recreate
    assert [op for op, _ in seen_calls] == ["allocate", "resume", "resume", "recreate"]
    for _, env in seen_calls:
        claims = verify_computer_tunnel_token(env["PUPPYONE_TUNNEL_TOKEN"], secret=secret)
        assert claims.purpose == TOKEN_PURPOSE_BOOT
        assert claims.expires_at - claims.issued_at == 900
    assert channel.tunnel_boot_env == {}

    # (c) Production-assembled gateway immediately swaps 900s boot token -> 300s session token on `ready`!
    set_computer_tunnel_gateway(None)
    gw = get_computer_tunnel_gateway()
    assert gw.validator is default_workbench_validator
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    client = TestClient(app)
    with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
        ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": boot_tok,
                "epoch": str(uuid4()),
                "platform": "windows",
            }
        )
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ready["token_purpose"] == TOKEN_PURPOSE_SESSION
        session_tok = ready["token"]
        assert session_tok != boot_tok
        session_claims = verify_computer_tunnel_token(session_tok, secret=secret)
        assert session_claims.purpose == TOKEN_PURPOSE_SESSION
        assert (
            session_claims.expires_at - session_claims.issued_at == DEFAULT_TOKEN_TTL_SECONDS == 300
        )
        assert session_claims.token_id != boot_claims.token_id

    # (d) Missing ReverseTunnelBootHooks fails fast.
    broken_provider = SimpleNamespace(
        name="broken_rt",
        capabilities=RuntimeCapabilities(recovery_backend=None, transport="reverse_tunnel"),
    )
    with pytest.raises(RuntimeError, match="prepare_tunnel_boot"):
        prepare_reverse_tunnel_boot(broken_provider, channel)

    # (e) provider_exec adapters are completely unaffected (no-op).
    exec_provider = SimpleNamespace(
        name="exec_only",
        capabilities=RuntimeCapabilities(recovery_backend=None, transport="provider_exec"),
    )
    assert prepare_reverse_tunnel_boot(exec_provider, channel) is None

    # Never logged any token.
    all_logs = "\n".join(f"{rec.getMessage()} {rec.__dict__}" for rec in caplog.records)
    for _, env in seen_calls:
        assert env["PUPPYONE_TUNNEL_TOKEN"] not in all_logs
    assert session_tok not in all_logs


def test_n1_transient_validator_errors_keep_tunnel_open_and_cache_heartbeat_queries(caplog):
    """N1: tri-state validation keeps live sockets open on DB outages and avoids DB queries on every heartbeat."""
    wid, gen = str(uuid4()), str(uuid4())
    secret = "n1-tri-state-validation-secret-at-least-32-bytes"
    mode = {"behavior": "valid"}
    calls = {"count": 0}

    def flaky_validator(w: str, g: str) -> bool:
        calls["count"] += 1
        assert (w, g) == (wid, gen)
        if mode["behavior"] == "error":
            raise RuntimeError("supabase connection pool timeout")
        return mode["behavior"] == "valid"

    tok, _ = issue_computer_tunnel_token(wid, gen, ttl_seconds=300, secret=secret)

    # 1. Handshake when DB is unreachable MUST still reject with CLOSE_INVALID (4003), never 4004.
    gw_err = ComputerTunnelGateway(validator=flaky_validator, secret=secret)
    set_computer_tunnel_gateway(gw_err)
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    client = TestClient(app)

    mode["behavior"] = "error"
    with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
        ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": tok,
                "epoch": str(uuid4()),
                "platform": "windows",
            }
        )
        with pytest.raises(Exception) as exc_hs:
            ws.receive_text()
        assert getattr(exc_hs.value, "code", None) == CLOSE_INVALID

    # 2. Heartbeat within 60s cache window makes ZERO extra DB queries!
    mode["behavior"] = "valid"
    calls["count"] = 0
    gw_cached = ComputerTunnelGateway(
        validator=flaky_validator,
        secret=secret,
        validation_cache_seconds=60.0,
    )
    set_computer_tunnel_gateway(gw_cached)
    with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
        ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": tok,
                "epoch": str(uuid4()),
                "platform": "windows",
            }
        )
        assert ws.receive_json()["type"] == "ready"
        assert calls["count"] == 1

        for _ in range(5):
            ws.send_json({"type": "heartbeat"})
            assert ws.receive_json() == {"type": "heartbeat_ack"}
        # Zero additional validator calls during heartbeat inside the 60s cache window.
        assert calls["count"] == 1

    # 3. When validator raises during BOTH heartbeat (cache expired) AND renew_token:
    #    - heartbeat stays open and returns heartbeat_ack (never 4004)
    #    - renew_token stays open and returns token_renew_deferred (never 4004)
    #    - once DB recovers, renew_token succeeds again
    #    - when DB confirms invalid (returns False), renew_token closes with 4004
    calls["count"] = 0
    gw_nocache = ComputerTunnelGateway(
        validator=flaky_validator,
        secret=secret,
        validation_cache_seconds=0.0,
    )
    set_computer_tunnel_gateway(gw_nocache)
    with (
        caplog.at_level(logging.WARNING),
        client.websocket_connect("/api/v1/computers/tunnel/connect") as ws,
    ):
        ws.send_json(
            {
                "type": "hello",
                "protocol": 1,
                "token": tok,
                "epoch": str(uuid4()),
                "platform": "windows",
            }
        )
        assert ws.receive_json()["type"] == "ready"
        assert calls["count"] == 1

        # Simulate transient Supabase failure while tunnel is online.
        mode["behavior"] = "error"
        ws.send_json({"type": "heartbeat"})
        assert ws.receive_json() == {"type": "heartbeat_ack"}
        assert calls["count"] == 2

        ws.send_json({"type": "renew_token"})
        deferred = ws.receive_json()
        assert deferred == {"type": "token_renew_deferred", "reason": "validation_unavailable"}
        assert calls["count"] == 3

        # Connection is still alive; once DB recovers, renewal succeeds normally.
        mode["behavior"] = "valid"
        ws.send_json({"type": "renew_token"})
        renewed = ws.receive_json()
        assert renewed["type"] == "token_renewed"
        assert renewed["token"].startswith(TOKEN_PREFIX)

        # Confirmed revocation (validator returns False) STILL closes with 4004!
        mode["behavior"] = "revoked"
        ws.send_json({"type": "renew_token"})
        with pytest.raises(Exception) as exc_rev:
            ws.receive_text()
        assert getattr(exc_rev.value, "code", None) == CLOSE_REVOKED

    assert any(
        rec.getMessage() == "computer_tunnel_live_validation_unavailable" for rec in caplog.records
    )


def test_n2_default_workbench_validator_uses_strict_state_whitelist(monkeypatch):
    """N2: only allocating/resuming/running/pausing are permitted; retained/paused/retired/cleanup_pending are rejected."""
    secret = "n2-whitelist-secret-key-at-least-32-bytes"
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)
    wid, gen = str(uuid4()), str(uuid4())
    db_rows = {wid: {"id": wid, "generation": gen, "state": "running", "owner_deleted_at": None}}
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    assert {"allocating", "resuming", "running", "pausing"} == ALLOWED_LIVE_WORKBENCH_STATES
    for allowed_state in ("allocating", "resuming", "running", "pausing"):
        db_rows[wid]["state"] = allowed_state
        assert default_workbench_validator(wid, gen) is True, allowed_state

    for rejected_state in ("retained", "paused", "retired", "cleanup_pending", "", "unknown"):
        db_rows[wid]["state"] = rejected_state
        assert default_workbench_validator(wid, gen) is False, rejected_state

    # Also verify over the production-assembled gateway that `retained` and `paused` return CLOSE_REVOKED (4004).
    set_computer_tunnel_gateway(None)
    gw = get_computer_tunnel_gateway()
    assert gw.validator is default_workbench_validator
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    client = TestClient(app)
    tok, _ = issue_computer_tunnel_token(wid, gen, ttl_seconds=300)

    for forbidden_state in ("retained", "paused"):
        db_rows[wid]["state"] = forbidden_state
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            with pytest.raises(Exception) as exc_info:
                ws.receive_text()
            assert getattr(exc_info.value, "code", None) == CLOSE_REVOKED


@pytest.mark.asyncio
async def test_n3_and_s4_single_use_boot_and_reconnect_credential_across_session_expiry(
    monkeypatch, caplog
):
    """N3 + S4: single-use boot token mints generation reconnect credential; survives disconnect > session TTL; rejected on delete/gen-change."""
    secret = "n3-s4-reconnect-and-single-use-boot-secret-32b"
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")

    wid, gen1, gen2 = str(uuid4()), str(uuid4()), str(uuid4())
    db_rows = {wid: {"id": wid, "generation": gen1, "state": "running", "owner_deleted_at": None}}
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    # 1. Single-use boot token (S4 + S6):
    #    - If socket drops after `ready` BEFORE first heartbeat, boot token is NOT yet consumed (S6).
    #    - Once client sends first heartbeat acknowledging `ready`, boot token IS consumed and replay fails (4003).
    set_computer_tunnel_gateway(None)
    gw = get_computer_tunnel_gateway()
    assert gw.validator is default_workbench_validator
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    client = TestClient(app)

    boot_tok, boot_claims = issue_computer_tunnel_token(
        wid, gen1, ttl_seconds=BOOT_TOKEN_TTL_SECONDS, purpose=TOKEN_PURPOSE_BOOT
    )
    with caplog.at_level(logging.DEBUG):
        # Simulate connection drop right after `ready` before any heartbeat (S6).
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws_drop:
            ws_drop.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": boot_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            ready_drop = ws_drop.receive_json()
            assert ready_drop["type"] == "ready"
        assert not is_boot_token_consumed(boot_claims.token_id)

        # Client retries with the same boot token, receives `ready`, and acknowledges via heartbeat.
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws:
            ws.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": boot_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            ready = ws.receive_json()
            assert ready["type"] == "ready"
            assert ready["token_purpose"] == TOKEN_PURPOSE_SESSION
            session_tok = ready["token"]
            reconnect_tok = ready["reconnect_token"]
            rec_claims = verify_computer_tunnel_token(reconnect_tok, secret=secret)
            assert rec_claims.purpose == TOKEN_PURPOSE_RECONNECT
            assert rec_claims.expires_at - rec_claims.issued_at == RECONNECT_TOKEN_TTL_SECONDS
            assert rec_claims.workbench_id == wid
            assert rec_claims.generation == gen1

            ws.send_json({"type": "heartbeat"})
            assert ws.receive_json() == {"type": "heartbeat_ack"}
            assert is_boot_token_consumed(boot_claims.token_id)

        # Replay of the exact same boot token MUST fail with CLOSE_INVALID (4003).
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws_replay:
            ws_replay.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": boot_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            with pytest.raises(Exception) as exc_rep:
                ws_replay.receive_text()
            assert getattr(exc_rep.value, "code", None) == CLOSE_INVALID

        # 2. Reconnect credential is rejected immediately after generation change, paused/retained, or deletion!
        db_rows[wid]["generation"] = gen2
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws_gen:
            ws_gen.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": reconnect_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            with pytest.raises(Exception) as exc_gen:
                ws_gen.receive_text()
            assert getattr(exc_gen.value, "code", None) == CLOSE_REVOKED

        db_rows[wid]["generation"] = gen1
        db_rows[wid]["state"] = "paused"
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws_paused:
            ws_paused.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": reconnect_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            with pytest.raises(Exception) as exc_paused:
                ws_paused.receive_text()
            assert getattr(exc_paused.value, "code", None) == CLOSE_REVOKED

        del db_rows[wid]
        with client.websocket_connect("/api/v1/computers/tunnel/connect") as ws_del:
            ws_del.send_json(
                {
                    "type": "hello",
                    "protocol": 1,
                    "token": reconnect_tok,
                    "epoch": str(uuid4()),
                    "platform": "windows",
                }
            )
            with pytest.raises(Exception) as exc_del:
                ws_del.receive_text()
            assert getattr(exc_del.value, "code", None) == CLOSE_REVOKED

    # 3. Real reverse-tunnel-client.mjs recovers automatically after a disconnect OUTLIVES the session token TTL!
    wid_live, gen_live = str(uuid4()), str(uuid4())
    db_rows[wid_live] = {
        "id": wid_live,
        "generation": gen_live,
        "state": "running",
        "owner_deleted_at": None,
    }
    port = _free_port()

    def build_short_session_gw() -> tuple[FastAPI, ComputerTunnelGateway]:
        # Short 1s session TTL so a 7s outage exceeds TTL (1s) + clock skew (5s) deterministically in unit tests.
        g = ComputerTunnelGateway(
            token_ttl_seconds=1,
            heartbeat_timeout=10.0,
            idle_timeout=30.0,
        )
        assert g.validator is default_workbench_validator
        set_computer_tunnel_gateway(g)
        a = FastAPI()
        a.include_router(computer_tunnel_gateway_router)
        return a, g

    with tempfile.TemporaryDirectory(prefix="puppyone-rt-n3-") as tmpdir:
        Path(tmpdir, "controller.mjs").write_text(
            "process.stdin.setEncoding('utf8');\n"
            "process.stdin.on('data', (d) => {\n"
            "  if (d.includes('ping')) {\n"
            "    process.stdout.write(JSON.stringify({ok:true}) + '\\n');\n"
            "    process.exit(0);\n"
            "  }\n"
            "});\n",
            encoding="utf-8",
        )
        app1, gw1 = build_short_session_gw()
        srv1 = _UvicornThread(app1, port, gw1)
        srv1.start()

        live_boot_tok, _ = issue_computer_tunnel_token(
            wid_live, gen_live, ttl_seconds=BOOT_TOKEN_TTL_SECONDS, purpose=TOKEN_PURPOSE_BOOT
        )
        env = {
            **{
                k: v
                for k, v in dict(subprocess.os.environ).items()
                if not k.startswith("PUPPYONE_TUNNEL")
            },
            "PUPPYONE_TUNNEL_URL": f"ws://127.0.0.1:{port}/api/v1/computers/tunnel/connect",
            "PUPPYONE_TUNNEL_TOKEN": live_boot_tok,
            "PUPPYONE_AGENT_ROOT": tmpdir,
            "PUPPYONE_TUNNEL_HEARTBEAT_MS": "500",
            "PUPPYONE_TUNNEL_RENEW_MS": "60000",
            "PUPPYONE_TUNNEL_RECONNECT_BASE_MS": "100",
            "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "250",
        }
        proc = subprocess.Popen(
            ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        srv2 = None
        try:
            deadline = time.monotonic() + 8.0
            while gw1.get_connection(wid_live, gen_live) is None:
                assert time.monotonic() < deadline
                await asyncio.sleep(0.05)
            conn1 = gw1.get_connection(wid_live, gen_live)
            assert conn1 is not None
            assert conn1.auth_purpose == TOKEN_PURPOSE_BOOT
            first_session_exp = conn1.claims.expires_at
            first_session_jti = conn1.claims.token_id

            # Stop gateway and wait PAST session expiry + 5s clock skew (7s > 1s + 5s).
            srv1.stop()
            await asyncio.sleep(7.0)
            assert time.time() > first_session_exp + 5

            # Restart gateway -> client's session token is expired; it MUST recover with its reconnect credential!
            app2, gw2 = build_short_session_gw()
            srv2 = _UvicornThread(app2, port, gw2)
            srv2.start()

            deadline = time.monotonic() + 10.0
            while gw2.get_connection(wid_live, gen_live) is None:
                assert time.monotonic() < deadline, (
                    "reverse-tunnel-client did not recover with reconnect credential after session expiry"
                )
                await asyncio.sleep(0.05)
            conn2 = gw2.get_connection(wid_live, gen_live)
            assert conn2 is not None
            assert conn2.auth_purpose == TOKEN_PURPOSE_RECONNECT
            assert conn2.claims.purpose == TOKEN_PURPOSE_SESSION
            assert conn2.claims.token_id != first_session_jti
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            if srv2 is not None:
                srv2.stop()
            if srv1.thread.is_alive():
                srv1.stop()

    all_logs = "\n".join(f"{rec.getMessage()} {rec.__dict__}" for rec in caplog.records)
    for tok in (boot_tok, session_tok, reconnect_tok, live_boot_tok):
        assert tok not in all_logs


@pytest.mark.asyncio
async def test_s5_publish_computer_revocation_logs_warning_on_gateway_http_error(
    monkeypatch, caplog
):
    """S5: publish_computer_revocation checks HTTP status from device_gateway and logs a warning on 4xx/5xx."""
    port = _free_port()
    err_app = FastAPI()

    @err_app.post("/internal/computers/tunnel/{workbench_id}/disconnect")
    async def _fail_disconnect(workbench_id: str):
        _ = workbench_id
        from fastapi import HTTPException

        raise HTTPException(status_code=503, detail="gateway overloaded")

    srv = _UvicornThread(err_app, port)
    srv.start()
    try:
        monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", f"http://127.0.0.1:{port}")
        monkeypatch.setattr(
            settings,
            "HOST_GATEWAY_INTERNAL_SECRET",
            "s5-revocation-http-status-secret-32b",
        )
        monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")
        wid, gen = str(uuid4()), str(uuid4())
        with caplog.at_level(logging.WARNING):
            await publish_computer_revocation(wid, gen)
        assert any(
            rec.getMessage() == "computer_tunnel_revocation_notice_rejected"
            and getattr(rec, "status_code", None) == 503
            for rec in caplog.records
        )
    finally:
        srv.stop()


@pytest.mark.asyncio
async def test_p1_client_process_restart_reconnects_via_persisted_credential_file(monkeypatch):
    """P1: killing and restarting reverse-tunnel-client with identical boot env reconnects via persisted 0600 credential."""
    secret = "p1-client-restart-persisted-cred-secret-32b"
    port = _free_port()
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret)
    monkeypatch.setattr(settings, "HOST_GATEWAY_PUBLIC_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")

    wid, gen = str(uuid4()), str(uuid4())
    db_rows = {wid: {"id": wid, "generation": gen, "state": "running", "owner_deleted_at": None}}
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    set_computer_tunnel_gateway(None)
    gw = get_computer_tunnel_gateway()
    assert gw.validator is default_workbench_validator
    app = FastAPI()
    app.include_router(computer_tunnel_gateway_router)
    srv = _UvicornThread(app, port, gw)
    srv.start()

    class _AdapterTryingToOmitCredFile:
        name = "test_rt_restart"
        capabilities = RuntimeCapabilities(
            recovery_backend=None,
            transport="reverse_tunnel",
            platforms=frozenset({"linux"}),
        )

        def prepare_tunnel_boot(
            self, _host, *, connect_url: str, token: str, workbench_id: str, generation: str
        ):
            _ = workbench_id, generation
            # Intentionally try to supply a bogus/empty path; shared boot helper MUST override it.
            return {
                "PUPPYONE_TUNNEL_URL": connect_url,
                "PUPPYONE_TUNNEL_TOKEN": token,
                TUNNEL_CREDENTIAL_FILE_ENV: "",
            }

    host = SimpleNamespace(
        workbench_id=wid,
        generation=gen,
        binding={"platform": "linux"},
        resource={"workbench_id": wid, "workbench_generation": gen},
        tunnel_boot_env={},
    )
    boot_env = prepare_reverse_tunnel_boot(_AdapterTryingToOmitCredFile(), host)
    assert boot_env is not None
    assert boot_env[TUNNEL_CREDENTIAL_FILE_ENV] == "/run/puppyone-workbench/tunnel/reconnect.cred"
    boot_claims = verify_computer_tunnel_token(boot_env["PUPPYONE_TUNNEL_TOKEN"], secret=secret)

    procs: list[subprocess.Popen[bytes]] = []
    try:
        with tempfile.TemporaryDirectory(prefix="puppyone-rt-p1-") as tmpdir:
            cred_dir = Path(tmpdir) / "tunnel"
            cred_file = cred_dir / "reconnect.cred"
            proc_env = {
                **{
                    k: v
                    for k, v in dict(subprocess.os.environ).items()
                    if not k.startswith("PUPPYONE_TUNNEL")
                },
                **boot_env,
                # Point to writable test-scoped path while keeping the exact same boot token & URL.
                TUNNEL_CREDENTIAL_FILE_ENV: str(cred_file),
                "PUPPYONE_AGENT_ROOT": tmpdir,
                "PUPPYONE_TUNNEL_HEARTBEAT_MS": "500",
                "PUPPYONE_TUNNEL_RECONNECT_BASE_MS": "100",
                "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "400",
            }

            # 1. Initial boot with single-use boot token.
            p1 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=proc_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p1)

            deadline = time.monotonic() + 10.0
            while (
                gw.get_connection(wid, gen) is None
                or not is_boot_token_consumed(boot_claims.token_id)
                or not cred_file.exists()
            ):
                assert time.monotonic() < deadline, (
                    "Initial boot did not connect, persist credential, and acknowledge heartbeat"
                )
                await asyncio.sleep(0.05)

            conn1 = gw.get_connection(wid, gen)
            assert conn1 is not None
            assert conn1.auth_purpose == TOKEN_PURPOSE_BOOT
            first_epoch = conn1.epoch
            first_session_jti = conn1.claims.token_id

            # Verify strict POSIX permissions: parent dir 0700, credential file 0600.
            assert stat.S_IMODE(cred_dir.stat().st_mode) == 0o700
            assert stat.S_IMODE(cred_file.stat().st_mode) == 0o600
            persisted = cred_file.read_text(encoding="utf-8").strip()
            persisted_claims = verify_computer_tunnel_token(persisted, secret=secret)
            assert persisted_claims.purpose == TOKEN_PURPOSE_RECONNECT
            assert persisted_claims.workbench_id == wid
            assert persisted_claims.generation == gen

            # 2. SIGKILL client (crash / service restart / VM reboot) and wait for gateway disconnect.
            p1.send_signal(signal.SIGKILL)
            p1.wait(timeout=5)
            drop_deadline = time.monotonic() + 10.0
            while gw.get_connection(wid, gen) is not None:
                assert time.monotonic() < drop_deadline, "Gateway did not drop killed client"
                await asyncio.sleep(0.05)

            # 3. Restart a fresh client process with the EXACT SAME boot env (spent boot token + cred file).
            p2 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=proc_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p2)

            back_deadline = time.monotonic() + 10.0
            while gw.get_connection(wid, gen) is None:
                assert time.monotonic() < back_deadline, (
                    "Restarted client did not reconnect via persisted reconnect credential (P1)"
                )
                await asyncio.sleep(0.05)

            conn2 = gw.get_connection(wid, gen)
            assert conn2 is not None
            assert conn2.auth_purpose == TOKEN_PURPOSE_RECONNECT
            assert conn2.claims.purpose == TOKEN_PURPOSE_SESSION
            assert conn2.epoch != first_epoch
            assert conn2.claims.token_id != first_session_jti

            # 4. Revocation (4004) wipes the persisted credential file and stops the client.
            await gw.revoke(wid, gen)
            wipe_deadline = time.monotonic() + 5.0
            while cred_file.exists() or p2.poll() is None:
                assert time.monotonic() < wipe_deadline, (
                    "Revoked client did not wipe persisted credential file and exit"
                )
                await asyncio.sleep(0.05)
            assert not cred_file.exists()
    finally:
        for p in procs:
            if p.poll() is None:
                p.kill()
                with suppress(Exception):
                    p.wait(timeout=3)
        srv.stop()


@pytest.mark.asyncio
async def test_q1_stale_and_corrupted_credential_file_fall_back_to_fresh_boot_token(monkeypatch):
    """Q1: stale (rotated-key) or corrupted credential files never shadow a fresh boot token; reconnect also rotates reconnect_token."""
    secret_s1 = "q1-old-signing-secret-at-least-32-bytes-1"
    secret_s2 = "q1-new-signing-secret-at-least-32-bytes-2"
    port = _free_port()
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret_s1)
    monkeypatch.setattr(settings, "HOST_GATEWAY_PUBLIC_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_URL", "")
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")

    wid, gen = str(uuid4()), str(uuid4())
    db_rows = {wid: {"id": wid, "generation": gen, "state": "running", "owner_deleted_at": None}}
    monkeypatch.setattr(
        "src.infra.supabase.dependencies.get_supabase_client",
        lambda: _FakeCloudWorkbenchesDB(db_rows),
    )

    def make_client_env(boot_tok: str, cred_file: Path, agent_root: str) -> dict[str, str]:
        return {
            **{
                k: v
                for k, v in dict(subprocess.os.environ).items()
                if not k.startswith("PUPPYONE_TUNNEL")
            },
            "PUPPYONE_TUNNEL_URL": f"ws://127.0.0.1:{port}/api/v1/computers/tunnel/connect",
            "PUPPYONE_TUNNEL_TOKEN": boot_tok,
            TUNNEL_CREDENTIAL_FILE_ENV: str(cred_file),
            "PUPPYONE_AGENT_ROOT": agent_root,
            "PUPPYONE_TUNNEL_HEARTBEAT_MS": "500",
            "PUPPYONE_TUNNEL_RECONNECT_BASE_MS": "80",
            "PUPPYONE_TUNNEL_RECONNECT_MAX_MS": "250",
        }

    procs: list[subprocess.Popen[bytes]] = []
    srv1 = None
    srv2 = None
    try:
        with tempfile.TemporaryDirectory(prefix="puppyone-rt-q1-") as tmpdir:
            cred_dir = Path(tmpdir) / "tunnel"
            cred_file = cred_dir / "reconnect.cred"

            # --- Part A (Scenario C): Secret rotation S1 -> S2 while S1 reconnect.cred stays on disk ---
            set_computer_tunnel_gateway(None)
            gw1 = get_computer_tunnel_gateway()
            assert gw1.validator is default_workbench_validator
            app1 = FastAPI()
            app1.include_router(computer_tunnel_gateway_router)
            srv1 = _UvicornThread(app1, port, gw1)
            srv1.start()

            boot_s1, _ = issue_computer_tunnel_token(
                wid, gen, ttl_seconds=BOOT_TOKEN_TTL_SECONDS, purpose=TOKEN_PURPOSE_BOOT
            )
            p1 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=make_client_env(boot_s1, cred_file, tmpdir),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p1)

            deadline = time.monotonic() + 10.0
            while gw1.get_connection(wid, gen) is None or not cred_file.exists():
                assert time.monotonic() < deadline
                await asyncio.sleep(0.05)

            persisted_s1 = cred_file.read_text(encoding="utf-8").strip()
            assert verify_computer_tunnel_token(persisted_s1, secret=secret_s1).purpose == (
                TOKEN_PURPOSE_RECONNECT
            )

            # Machine pauses; gateway stops; signing secret rotates S1 -> S2.
            p1.send_signal(signal.SIGKILL)
            p1.wait(timeout=5)
            srv1.stop()
            srv1 = None
            clear_revoked_credentials()

            monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", secret_s2)
            set_computer_tunnel_gateway(None)
            gw2 = get_computer_tunnel_gateway()
            assert gw2.validator is default_workbench_validator
            app2 = FastAPI()
            app2.include_router(computer_tunnel_gateway_router)
            srv2 = _UvicornThread(app2, port, gw2)
            srv2.start()

            # Resume computer with fresh S2 boot token while stale S1 reconnect.cred is STILL on disk!
            boot_s2, boot_s2_claims = issue_computer_tunnel_token(
                wid, gen, ttl_seconds=BOOT_TOKEN_TTL_SECONDS, purpose=TOKEN_PURPOSE_BOOT
            )
            p2 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=make_client_env(boot_s2, cred_file, tmpdir),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p2)

            deadline = time.monotonic() + 10.0
            while (
                gw2.get_connection(wid, gen) is None
                or not is_boot_token_consumed(boot_s2_claims.token_id)
                or cred_file.read_text(encoding="utf-8").strip() == persisted_s1
            ):
                assert time.monotonic() < deadline, (
                    "Resumed client with stale S1 credential file did not fall back to fresh S2 boot token (Q1)"
                )
                await asyncio.sleep(0.05)

            conn2 = gw2.get_connection(wid, gen)
            assert conn2 is not None
            assert conn2.auth_purpose == TOKEN_PURPOSE_BOOT
            persisted_s2 = cred_file.read_text(encoding="utf-8").strip()
            s2_claims = verify_computer_tunnel_token(persisted_s2, secret=secret_s2)
            assert s2_claims.purpose == TOKEN_PURPOSE_RECONNECT
            with pytest.raises(TunnelCredentialError):
                verify_computer_tunnel_token(persisted_s2, secret=secret_s1)

            # Restart client again -> connects with S2 reconnect credential AND receives rotated reconnect_token!
            p2.send_signal(signal.SIGKILL)
            p2.wait(timeout=5)
            drop_deadline = time.monotonic() + 10.0
            while gw2.get_connection(wid, gen) is not None:
                assert time.monotonic() < drop_deadline
                await asyncio.sleep(0.05)

            p3 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=make_client_env(boot_s2, cred_file, tmpdir),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p3)
            deadline = time.monotonic() + 10.0
            while (
                gw2.get_connection(wid, gen) is None
                or cred_file.read_text(encoding="utf-8").strip() == persisted_s2
            ):
                assert time.monotonic() < deadline
                await asyncio.sleep(0.05)

            conn3 = gw2.get_connection(wid, gen)
            assert conn3 is not None
            assert conn3.auth_purpose == TOKEN_PURPOSE_RECONNECT
            rotated_s2 = cred_file.read_text(encoding="utf-8").strip()
            rotated_claims = verify_computer_tunnel_token(rotated_s2, secret=secret_s2)
            assert rotated_claims.purpose == TOKEN_PURPOSE_RECONNECT
            assert rotated_claims.token_id != s2_claims.token_id

            p3.send_signal(signal.SIGKILL)
            p3.wait(timeout=5)
            drop_deadline = time.monotonic() + 10.0
            while gw2.get_connection(wid, gen) is not None:
                assert time.monotonic() < drop_deadline
                await asyncio.sleep(0.05)

            # --- Part B: Corrupted credential file on disk is deleted & ignored; fresh boot succeeds ---
            cred_file.write_text("not-a-valid-p1ct1-token\n", encoding="utf-8")
            cred_file.chmod(0o600)
            boot_s2_corrupt, _ = issue_computer_tunnel_token(
                wid, gen, ttl_seconds=BOOT_TOKEN_TTL_SECONDS, purpose=TOKEN_PURPOSE_BOOT
            )
            p4 = subprocess.Popen(
                ["node", str(AGENT_WORKER_DIR / "reverse-tunnel-client.mjs")],
                env=make_client_env(boot_s2_corrupt, cred_file, tmpdir),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            procs.append(p4)
            deadline = time.monotonic() + 10.0
            while (
                gw2.get_connection(wid, gen) is None
                or not cred_file.exists()
                or cred_file.read_text(encoding="utf-8").strip() == "not-a-valid-p1ct1-token"
            ):
                assert time.monotonic() < deadline, (
                    "Client did not recover from corrupted credential file on startup (Q1)"
                )
                await asyncio.sleep(0.05)
            conn4 = gw2.get_connection(wid, gen)
            assert conn4 is not None
            assert conn4.auth_purpose == TOKEN_PURPOSE_BOOT
            healed = cred_file.read_text(encoding="utf-8").strip()
            assert verify_computer_tunnel_token(healed, secret=secret_s2).purpose == (
                TOKEN_PURPOSE_RECONNECT
            )
    finally:
        for p in procs:
            if p.poll() is None:
                p.kill()
                with suppress(Exception):
                    p.wait(timeout=3)
        if srv2 is not None:
            srv2.stop()
        if srv1 is not None:
            srv1.stop()
