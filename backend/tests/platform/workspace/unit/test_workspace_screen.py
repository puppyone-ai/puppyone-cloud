"""The Cloud Computer's screen reaches a viewer only through a one-time ticket.

The renderer never holds a session token, so the authenticated API issues an
HMAC ticket bound to one user, workspace and generation; the WebSocket presents
it once, as a subprotocol. The bridge copies bytes without parsing them and
ends when the viewer leaves, the machine changes or the owner's toggle is off.
"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.platform.workspace import screen as screen_module
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.screen import (
    TICKET_PREFIX,
    ScreenTickets,
    WorkspaceScreen,
    ticket_from_protocols,
)

DESKTOP = {"provider": "docker", "profile": "personal_agent", "artifact": "image"}


def workspace(**changes):
    row = {
        "id": "w1",
        "user_id": "u1",
        "project_id": "p1",
        "generation": "g1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "agent_registration_id": None,
        "state": "running",
        "binding": DESKTOP,
        "sandbox_settings": {},
    }
    row.update(changes)
    return row


class Clock:
    def __init__(self):
        self.now = 1_000_000.0

    def __call__(self):
        return self.now


class FakeStream:
    def __init__(self, chunks):
        self.chunks, self.written, self.closed = list(chunks), [], False

    async def read(self, limit):
        await asyncio.sleep(0)
        return self.chunks.pop(0) if self.chunks else b""

    async def write(self, data):
        self.written.append(data)

    async def close(self):
        self.closed = True


class FakeSocket:
    def __init__(self, messages):
        self.inbox, self.sent = asyncio.Queue(), []
        for message in messages:
            self.inbox.put_nowait(message)

    async def receive(self):
        return await self.inbox.get()

    async def send_bytes(self, data):
        self.sent.append(data)


def service_for(row, stream=None):
    runtime = SimpleNamespace(
        running_connection=AsyncMock(return_value="connection"),
        open_stream=AsyncMock(return_value=stream),
        aclose=AsyncMock(),
    )
    return SimpleNamespace(
        context=Mock(return_value=({"workbench": row, "revision": {"r": 1}}, None)),
        connection=AsyncMock(),
        channel_factory=Mock(return_value=SimpleNamespace(runtime=runtime)),
        repository=SimpleNamespace(
            activity=Mock(),
            personal_agent_get=Mock(return_value=row),
        ),
        runtime=runtime,
    )


@pytest.fixture(autouse=True)
def streaming_provider(monkeypatch):
    provider = SimpleNamespace(capabilities=SimpleNamespace(streams=frozenset({"screen"})))
    monkeypatch.setattr(screen_module, "runtime_provider", lambda name: provider)
    return provider


def test_a_ticket_is_redeemed_once_for_its_project_only():
    clock = Clock()
    tickets = ScreenTickets("secret", clock=clock)
    token, expires = tickets.issue(workspace())
    assert expires == int(clock.now) + 60
    with pytest.raises(PermissionError):
        tickets.redeem(token, "another-project")
    claims = tickets.redeem(token, "p1")
    assert (claims["sub"], claims["workbench"], claims["generation"]) == ("u1", "w1", "g1")
    with pytest.raises(PermissionError):
        tickets.redeem(token, "p1")


def test_forged_expired_and_foreign_tickets_fail_alike():
    clock = Clock()
    tickets = ScreenTickets("secret", clock=clock)
    token, _ = tickets.issue(workspace())
    payload, signature = token.split(".")
    flipped = ("y" if signature[0] == "x" else "x") + signature[1:]
    for forged in (f"{payload}.{flipped}", "garbage", payload):
        with pytest.raises(PermissionError):
            tickets.redeem(forged, "p1")
    with pytest.raises(PermissionError):
        ScreenTickets("other-secret", clock=clock).redeem(token, "p1")
    clock.now += 61
    with pytest.raises(PermissionError):
        tickets.redeem(token, "p1")


def test_the_ticket_travels_as_a_subprotocol():
    header = f"puppyone.screen.v1, {TICKET_PREFIX}abc.def"
    assert ticket_from_protocols(header) == "abc.def"
    assert ticket_from_protocols("puppyone.screen.v1") is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("row", "code", "reason"),
    [
        (workspace(state="paused"), "workbench_not_running", None),
        (workspace(sandbox_settings={"screen_stream": False}), "screen_unavailable", "user_disabled"),
    ],
)
async def test_session_refuses_before_issuing(row, code, reason):
    screen = WorkspaceScreen(service_for(row), ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as error:
        await screen.session("u1", "p1")
    assert error.value.detail["code"] == code
    assert error.value.detail.get("reason") == reason


@pytest.mark.asyncio
async def test_session_requires_paid_desktop_entitlement():
    svc = service_for(
        workspace(binding={"provider": "docker", "profile": "personal_agent", "artifact": "x"})
    )
    svc.desktop_entitled = AsyncMock(return_value=(False, "desktop_plan_required"))
    screen = WorkspaceScreen(svc, ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as error:
        await screen.session("u1", "p1")
    assert error.value.status_code == 402
    assert error.value.detail["code"] == "desktop_plan_required"


@pytest.mark.asyncio
async def test_session_refuses_unprovisioned_or_host_vm():
    svc_none = service_for(None)
    screen_none = WorkspaceScreen(svc_none, ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as exc_none:
        await screen_none.session("u1", "p1")
    assert exc_none.value.status_code == 409
    assert exc_none.value.detail == {"code": "screen_unavailable", "reason": "not_installed"}

    host_vm = workspace(
        is_default=True,
        workbench_kind="project_host",
        binding={"provider": "fly", "profile": "base", "artifact": "img"},
    )
    svc_host = service_for(host_vm)
    screen_host = WorkspaceScreen(svc_host, ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as exc_host:
        await screen_host.session("u1", "p1")
    assert exc_host.value.status_code == 409
    assert exc_host.value.detail == {"code": "screen_unavailable", "reason": "not_installed"}


@pytest.mark.asyncio
async def test_session_never_replaces_legacy_workspace_missing_screen_capability():
    row = workspace(binding={"provider": "fly", "profile": "personal_agent", "artifact": "old"})
    svc = service_for(row)
    svc.desktop_entitled = AsyncMock(return_value=(True, "paid_plan"))
    svc.connection = AsyncMock(
        side_effect=WorkspaceError(409, {"code": "workspace_capability_missing"})
    )
    svc.lifecycle = SimpleNamespace(apply_profile=AsyncMock())
    screen = WorkspaceScreen(svc, ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as exc:
        await screen.session("u1", "p1")
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "workspace_capability_missing"
    svc.lifecycle.apply_profile.assert_not_awaited()
    assert svc.connection.await_count == 1


@pytest.mark.asyncio
async def test_session_requires_a_streaming_provider(streaming_provider):
    streaming_provider.capabilities.streams = frozenset()
    screen = WorkspaceScreen(service_for(workspace()), ScreenTickets("secret"))
    with pytest.raises(WorkspaceError) as error:
        await screen.session("u1", "p1")
    assert error.value.detail == {"code": "screen_unavailable", "reason": "unsupported"}


@pytest.mark.asyncio
async def test_session_checks_the_running_image_and_issues_a_ticket():
    service = service_for(workspace())
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    session = await screen.session("u1", "p1")
    service.connection.assert_awaited_once()
    assert service.connection.await_args.kwargs == {"capabilities": {"screen_stream"}}
    assert session["transport"] == "vnc" and session["protocol"] == "puppyone.screen.v1"
    row, _ = await screen.admit("p1", session["ticket"])
    assert row["id"] == "w1"


@pytest.mark.asyncio
async def test_a_replaced_computer_invalidates_its_ticket():
    service = service_for(workspace())
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    session = await screen.session("u1", "p1")
    service.repository.personal_agent_get.return_value = workspace(generation="g2")
    with pytest.raises(WorkspaceError) as error:
        await screen.admit("p1", session["ticket"])
    assert error.value.detail["code"] == "workbench_generation_changed"


@pytest.mark.asyncio
async def test_bridge_copies_bytes_both_ways_and_releases_the_stream():
    stream = FakeStream([b"RFB 003.008\n", b"frame"])
    service = service_for(workspace(), stream)
    socket = FakeSocket([{"type": "websocket.receive", "bytes": b"RFB 003.008\n"}])
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    await screen.bridge(socket, workspace(), {"revision": {}})
    assert socket.sent == [b"RFB 003.008\n", b"frame"]
    assert stream.closed
    service.runtime.open_stream.assert_awaited_once()
    assert service.runtime.open_stream.await_args.args[1] == "screen"
    service.runtime.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_viewer_leaving_ends_the_bridge():
    class Endless(FakeStream):
        async def read(self, limit):
            await asyncio.sleep(3600)

    stream = Endless([])
    socket = FakeSocket([{"type": "websocket.disconnect"}])
    screen = WorkspaceScreen(service_for(workspace(), stream), ScreenTickets("secret"))
    await asyncio.wait_for(screen.bridge(socket, workspace(), {"revision": {}}), 5)
    assert stream.closed


def test_regional_ice_servers_and_ephemeral_turn_credentials(monkeypatch):
    import base64
    import hashlib
    import hmac
    import json

    from src.config import settings
    from src.platform.workspace.screen import (
        build_ice_servers,
        choose_fly_region,
        mint_turn_credentials,
        resolve_region,
    )

    clock = Clock()
    monkeypatch.setattr(settings, "CLOUD_SCREEN_STUN_URLS", "stun:stun.cloudflare.com:3478")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_URLS", "turn:global.turn:3478")
    monkeypatch.setattr(
        settings,
        "CLOUD_SCREEN_TURN_REGIONAL_URLS",
        json.dumps({"hkg": ["turns:hkg.turn:5349?transport=tcp"]}),
    )
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_SECRET", "turn-secret-key")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_TTL_SECONDS", 1800)

    assert choose_fly_region(country_code="CN") == "hkg"
    assert choose_fly_region(country_code="JP") == "nrt"
    assert resolve_region(workspace(binding={**DESKTOP, "region": "nrt"}), client_country="CN") == "nrt"
    assert resolve_region(workspace(), client_country="CN") == "hkg"

    servers = build_ice_servers(user_id="user_123", region="hkg", clock=clock)
    assert servers[0] == {"urls": ["stun:stun.cloudflare.com:3478"]}
    assert servers[1]["urls"] == ["turns:hkg.turn:5349?transport=tcp"]
    username = servers[1]["username"]
    assert username == f"{int(clock.now) + 1800}:user_123"
    expected_cred = base64.b64encode(
        hmac.new(b"turn-secret-key", username.encode(), hashlib.sha1).digest()
    ).decode("ascii")
    assert servers[1]["credential"] == expected_cred
    assert mint_turn_credentials("user_123", "turn-secret-key", ttl_seconds=1800, clock=clock) == (
        username,
        expected_cred,
    )


@pytest.mark.asyncio
async def test_session_negotiates_webrtc_when_provider_supports_signaling(streaming_provider):
    streaming_provider.capabilities.streams = frozenset({"screen", "screen_signal"})
    service = service_for(workspace())
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    session = await screen.session("u1", "p1", client_country="CN")
    assert session["transport"] == "vnc"
    assert session["transports"] == ["webrtc", "vnc"]
    assert session["signal_protocol"] == "puppyone.screen.signal.v1"
    assert session["region"] == "hkg"
    assert isinstance(session["ice_servers"], list) and session["ice_servers"]


@pytest.mark.asyncio
async def test_signal_relays_ndjson_sdp_and_injects_initial_ice_config(streaming_provider):
    import json

    streaming_provider.capabilities.streams = frozenset({"screen", "screen_signal"})

    class TextSocket(FakeSocket):
        async def send_text(self, text):
            self.sent.append(text)

    stream = FakeStream([b'{"type":"answer","sdp":"v=0"}\n'])
    service = service_for(workspace(), stream)
    socket = TextSocket(
        [
            {"type": "websocket.receive", "text": '{"type":"offer","sdp":"v=0"}'},
            {"type": "websocket.disconnect"},
        ]
    )
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    await screen.signal(socket, workspace(), {"revision": {}}, client_country="JP")
    assert service.runtime.open_stream.await_args.args[1] == "screen_signal"
    assert stream.closed
    written_msgs = [json.loads(chunk.decode()) for chunk in stream.written]
    assert written_msgs[0]["type"] == "config"
    assert written_msgs[0]["region"] == "nrt"
    assert written_msgs[1] == {"type": "offer", "sdp": "v=0"}
    assert [json.loads(msg) for msg in socket.sent] == [{"type": "answer", "sdp": "v=0"}]


@pytest.mark.asyncio
async def test_cloudflare_turn_mints_caches_and_falls_back(monkeypatch):
    from src.config import settings
    from src.platform.workspace.screen import (
        clear_cloudflare_turn_cache,
        resolve_ice_servers,
    )

    clear_cloudflare_turn_cache()
    clock = Clock()
    calls: list[dict] = []

    class FakeResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return {
                "iceServers": [
                    {"urls": ["stun:stun.cloudflare.com:3478"]},
                    {
                        "urls": [
                            "turn:turn.cloudflare.com:3478?transport=udp",
                            "turn:turn.cloudflare.com:443?transport=udp",
                            "turns:turn.cloudflare.com:443?transport=tcp",
                        ],
                        "username": "cf-ephemeral-user",
                        "credential": "cf-ephemeral-cred",
                    },
                ]
            }

    class FakeClient:
        def __init__(self, *, fail: bool = False):
            self.fail = fail

        async def post(self, url, *, headers=None, json=None, timeout=None):
            calls.append({"url": url, "headers": headers, "json": json})
            if self.fail:
                raise RuntimeError("network timeout")
            return FakeResponse()

    monkeypatch.setattr(settings, "CLOUD_SCREEN_CF_TURN_KEY_ID", "3ccc963ffe0d8c58c8c8e85e83ff4994")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_CF_TURN_API_TOKEN", "secret-cf-token")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_TTL_SECONDS", 3600)
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_URLS", "")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_REGIONAL_URLS", "")
    monkeypatch.setattr(settings, "CLOUD_SCREEN_STUN_URLS", "stun:stun.cloudflare.com:3478")

    client = FakeClient()
    first = await resolve_ice_servers(user_id="u1", region="hkg", clock=clock, http_client=client)
    second = await resolve_ice_servers(user_id="u1", region="hkg", clock=clock, http_client=client)

    assert len(calls) == 1
    assert calls[0]["url"].endswith("/3ccc963ffe0d8c58c8c8e85e83ff4994/credentials/generate-ice-servers")
    assert calls[0]["headers"]["Authorization"] == "Bearer secret-cf-token"
    assert calls[0]["json"] == {"ttl": 3600}
    assert first == second
    assert first[1]["username"] == "cf-ephemeral-user"
    assert first[1]["credential"] == "cf-ephemeral-cred"
    assert "turn:turn.cloudflare.com:443?transport=udp" in first[1]["urls"]

    # After cache expiry + API error, gracefully falls back to static STUN without breaking screen.
    clock.now += 2000
    fallback = await resolve_ice_servers(
        user_id="u1", region="hkg", clock=clock, http_client=FakeClient(fail=True)
    )
    assert fallback == [{"urls": ["stun:stun.cloudflare.com:3478"]}]
    clear_cloudflare_turn_cache()


@pytest.mark.asyncio
async def test_screen_session_never_replaces_running_compute_synchronously(streaming_provider):
    streaming_provider.capabilities.streams = frozenset({"screen", "screen_signal"})
    stale_row = workspace(
        binding={**DESKTOP, "artifact": "registry.fly.io/app@sha256:old"},
        resource={"provider": "fly", "resource_id": "m-old"},
    )
    service = service_for(stale_row)
    service.lifecycle = SimpleNamespace(apply_profile=AsyncMock())
    screen = WorkspaceScreen(service, ScreenTickets("secret"))
    session = await screen.session("u1", "p1", client_country="CN")

    # Opening Screen must NEVER run unleased destructive compute replacement on a
    # running VM; paused VMs upgrade safely under `begin_open` in `agent-worker`.
    service.lifecycle.apply_profile.assert_not_awaited()
    assert session["ticket"]
    assert session["transports"] == ["webrtc", "vnc"]


@pytest.mark.asyncio
async def test_resume_never_replaces_existing_machine_on_image_rollout(monkeypatch):
    from src.platform.workspace import lifecycle as lifecycle_mod
    from src.platform.workspace.lifecycle import WorkbenchLifecycle

    row = workspace(
        state="resuming",
        version=10,
        operation_id="op-1",
        binding={"provider": "fly", "profile": "desktop", "artifact": "registry.fly.io/app@sha256:old"},
        resource={"provider": "fly", "resource_id": "m-old", "volume_id": "vol-1"},
    )
    monkeypatch.setattr(
        lifecycle_mod,
        "new_binding",
        lambda _prov, _row=None: {
            "provider": "fly",
            "profile": "desktop",
            "artifact": "registry.fly.io/app@sha256:new",
        },
    )
    existing_runtime = SimpleNamespace(
        name="fly",
        replace_compute=AsyncMock(),
        resume=AsyncMock(),
    )
    host = SimpleNamespace(runtime=existing_runtime, resource=dict(row["resource"]))
    svc = SimpleNamespace(
        repository=SimpleNamespace(update_binding_and_resource=Mock()),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        channel_factory=Mock(),
        providers=Mock(),
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
    )
    lc = WorkbenchLifecycle(svc)
    result = await lc._resume_or_upgrade(row, host)

    assert result == row
    existing_runtime.resume.assert_awaited_once_with(host)
    existing_runtime.replace_compute.assert_not_awaited()
    svc.channel_factory.assert_not_called()
    svc.repository.update_binding_and_resource.assert_not_called()
