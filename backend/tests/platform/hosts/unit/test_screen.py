"""A screen is granted to one device connection, never to a folder or a VM."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.platform.hosts import screen
from src.platform.hosts.gateway import DeviceConnection
from src.platform.workspace.screen import ice


@pytest.fixture
def pair(monkeypatch):
    owner, caller, target = str(uuid4()), uuid4(), uuid4()
    user = SimpleNamespace(user_id=owner, role="authenticated", session_id=str(uuid4()))
    person = Mock(return_value=user)
    conn = DeviceConnection(target, uuid4(), AsyncMock(), owner)
    auth = Mock()
    auth.verify_caller.return_value = caller
    gateway = SimpleNamespace(connections={target: conn}, authentication=auth)
    viewer = AsyncMock()
    viewer.headers = {"authorization": "Bearer viewer"}
    outbound, inbound, requests = asyncio.Queue(), asyncio.Queue(), asyncio.Queue()
    viewer.send_json.side_effect = outbound.put
    viewer.receive_text.side_effect = inbound.get
    conn.websocket.send_json.side_effect = requests.put
    paid = Mock(return_value=True)
    monkeypatch.setattr(screen, "personal_screen_entitled", paid)
    monkeypatch.setattr(screen, "_personal", lambda *args: True)
    monkeypatch.setattr(ice, "resolve_ice_servers", AsyncMock(return_value=[{"urls":["stun:example.test","turn:example.test"]}]))
    return SimpleNamespace(**locals())


@pytest.mark.asyncio
@pytest.mark.parametrize("down", [True, False])
async def test_paid_seat_checked_before_probe(pair, down):
    pair.paid.return_value = False
    if down:
        pair.paid.side_effect = screen.WorkspaceError(503, "unavailable")
    await screen.serve_screen(pair.gateway, pair.viewer, pair.target, pair.person)
    pair.paid.assert_called_once_with(pair.owner)
    code = "desktop_entitlement_unavailable" if down else "desktop_plan_required"
    pair.viewer.send_json.assert_awaited_once_with({"type": "error", "code": code})
    assert pair.requests.empty() and not pair.conn.screens
    ice.resolve_ice_servers.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("during_check", [False, True])
async def test_full_group_reports_busy_without_forwarding_a_probe(pair, during_check):
    def fill(*_):
        pair.conn.screens.update({str(i): screen.Screen(pair.caller) for i in range(screen.MAX_DISPLAYS)})
        return True

    if during_check:
        pair.paid.side_effect = fill
    else:
        fill()
    await screen.serve_screen(pair.gateway, pair.viewer, pair.target, pair.person)
    pair.viewer.send_json.assert_awaited_once_with({"type": "error", "code": "busy"})
    assert pair.requests.empty()
    ice.resolve_ice_servers.assert_not_awaited()


@pytest.mark.asyncio
async def test_seat_lost_during_selection(pair):
    pair.paid.side_effect = [True, False]
    task, _ = await negotiate(pair)
    await asyncio.wait_for(task, 2)
    assert (await get(pair.requests))["data"]["type"] == "close"
    ice.resolve_ice_servers.assert_not_awaited()


async def get(queue):
    return await asyncio.wait_for(queue.get(), 2)


async def negotiate(p, **choice):
    task = asyncio.create_task(screen.serve_screen(p.gateway, p.viewer, p.target, p.person))
    probe = await get(p.requests)
    assert probe["data"] == {"type": "probe", "version": 1}

    def host(data):
        assert screen.receive_screen(p.conn, {**probe, "data": data})

    host({"type": "displays", "displays": [{"id": "1"}], "control": False})
    caps = await get(p.outbound)
    p.inbound.put_nowait(
        json.dumps(
            {"type": "select", "ticket": caps["ticket"], "display": "1", "control": False, **choice}
        )
    )
    return task, host


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["other_owner", "anonymous", "vm", "self", "revoked", "offline"])
async def test_admission(pair, monkeypatch, change):
    p = pair
    if change == "other_owner":
        p.conn.owner = str(uuid4())
    if change == "anonymous":
        p.user.is_anonymous = True
    if change == "vm":
        monkeypatch.setattr(screen, "_personal", lambda *args: False)
    if change == "self":
        p.auth.verify_caller.return_value = p.target
    if change == "revoked":
        p.auth.verify_caller.side_effect = ValueError()
    if change == "offline":
        p.conn.closed = True
    await screen.serve_screen(p.gateway, p.viewer, p.target, p.person)
    p.viewer.close.assert_awaited_once()
    assert not p.conn.screens and p.requests.empty()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "invalid", [{"control": True}, {"control": "yes"}, {"display": "2"}, {"ticket": "stale"}]
)
async def test_selection_must_match_offer(pair, invalid):
    task, _ = await negotiate(pair, **invalid)
    await asyncio.wait_for(task, 2)
    assert (await get(pair.requests))["data"]["type"] == "close"
    assert not pair.conn.screens


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reason", ["revoke", "epoch", "token", "key", "input", "replay", "overflow", "unpaid", "down"]
)
async def test_signaling_lease_ends_without_affecting_tunnels(pair, monkeypatch, reason):
    p = pair
    monkeypatch.setattr(screen, "LEASE", 0.1)
    task, host = await negotiate(p)
    assert (await get(p.requests))["data"] == {
        "type": "open",
        "display": "1",
        "control": False,
        "ice_servers": [{"urls":["turn:example.test"]}],
    }
    p.conn.tunnels["keep"] = object()
    host({"type": "opened"})
    assert (await get(p.outbound))["type"] == "session"
    p.inbound.put_nowait('{"type":"offer","sdp":"v=0"}')
    assert (await get(p.requests))["data"]["type"] == "offer"
    host({"type": "answer", "sdp": "answer"})
    assert (await get(p.outbound))["sdp"] == "answer"
    assert (await get(p.requests))["data"]["type"] == "renew"
    assert p.auth.verify_caller.call_args.kwargs["scope"] == "screen"
    assert p.auth.verify_caller.call_args.kwargs["target"] == str(p.target)
    if reason == "unpaid":
        p.paid.return_value = False
    if reason == "down":
        p.paid.side_effect = screen.WorkspaceError(503, "unavailable")
    if reason == "revoke":
        screen.end_screens(p.conn, p.caller)
    if reason == "epoch":
        p.gateway.connections.clear()
    if reason == "token":
        p.person.return_value = None
    if reason == "key":
        p.auth.repository.command.side_effect = ValueError()
    if reason == "input":
        p.inbound.put_nowait('{"type":"control"}')
    if reason == "replay":
        p.inbound.put_nowait('{"type":"select"}')
    if reason == "overflow":
        host({"type": "ice", "candidate": "x" * 65536})
    await asyncio.wait_for(task, 2)
    assert (await get(p.requests))["data"]["type"] == "close"
    assert not p.conn.screens and "keep" in p.conn.tunnels


def test_only_relay_candidates_survive():
    from src.platform.workspace.screen.relay import relay_signal, turn_servers
    direct = "candidate:1 1 udp 1 192.0.2.1 1000 typ host"
    relay = "candidate:2 1 udp 1 192.0.2.2 1000 typ relay"
    assert relay_signal({"type": "config"}) is None
    assert relay_signal({"type": "ice", "candidate": direct}) is None
    assert relay_signal({"type": "ice", "candidate": relay})["candidate"] == relay
    assert turn_servers([{"urls": "stun:only.test"}]) == []
    for kind in ("offer", "answer"):
        data = {"type": kind, "sdp": f"v=0\r\na={direct}\r\na={relay}\r\n"}
        assert relay_signal(data)["sdp"] == f"v=0\r\na={relay}\r\n"


@pytest.mark.asyncio
async def test_cohort_disabled_never_probes(pair, monkeypatch):
    monkeypatch.setattr(screen, "disabled_for", lambda owner: {"screen"})
    await screen.serve_screen(pair.gateway, pair.viewer, pair.target, pair.person)
    assert (await get(pair.outbound))["code"] == "disabled"
    assert pair.requests.empty() and not pair.conn.screens


@pytest.mark.asyncio
async def test_control_rollout_restricts_even_a_control_capable_host(pair, monkeypatch):
    monkeypatch.setattr(screen, "disabled_for", lambda owner: {"screen.control"})
    task = asyncio.create_task(screen.serve_screen(pair.gateway, pair.viewer, pair.target, pair.person))
    probe = await get(pair.requests)
    assert screen.receive_screen(pair.conn, {**probe, "data": {
        "type": "displays", "displays": [{"id": "1"}], "control": True}})
    offer = await get(pair.outbound)
    assert offer["control"] is False
    pair.inbound.put_nowait(json.dumps({
        "type": "select", "ticket": offer["ticket"], "display": "1", "control": True}))
    await asyncio.wait_for(task, 2)
    assert (await get(pair.requests))["data"]["type"] == "close"


@pytest.mark.asyncio
@pytest.mark.parametrize("ids", [["same", "same"], ["  "]])
async def test_ambiguous_display_does_not_get_a_ticket(pair, ids):
    task = asyncio.create_task(screen.serve_screen(pair.gateway, pair.viewer, pair.target, pair.person))
    probe = await get(pair.requests)
    assert screen.receive_screen(pair.conn, {**probe, "data": {
        "type": "displays", "displays": [{"id": i} for i in ids], "control": False}})
    await asyncio.wait_for(task, 2)
    assert (await get(pair.requests))["data"]["type"] == "close"
    while not pair.outbound.empty():
        assert "ticket" not in pair.outbound.get_nowait()


@pytest.mark.asyncio
async def test_second_display_has_own_ticket_and_stops_with_primary(pair):
    p = pair

    async def open_display(display, parent=None):
        inbound = asyncio.Queue()
        viewer = AsyncMock()
        viewer.headers = p.viewer.headers
        viewer.send_json.side_effect = p.outbound.put
        viewer.receive_text.side_effect = inbound.get
        task = asyncio.create_task(screen.serve_screen(p.gateway, viewer, p.target, p.person))
        probe = await get(p.requests)
        assert probe["data"]["type"] == "probe"

        def host(data):
            assert screen.receive_screen(p.conn, {**probe, "data": data})

        host({"type": "displays", "displays": [{"id": "a"}, {"id": "b"}],
              "control": True, "max_displays": 4})
        caps = await get(p.outbound)
        assert caps["max_displays"] == 2
        choice = {"type": "select", "ticket": caps["ticket"], "display": display,
                  "control": not parent}
        if parent:
            choice["parent"] = parent
        inbound.put_nowait(json.dumps(choice))
        opened = (await get(p.requests))["data"]
        assert opened["type"] == "open" and opened.get("parent") == parent
        assert opened["control"] == (parent is None)
        host({"type": "opened"})
        return task, await get(p.outbound)

    main, offer = await open_display("a")
    child, preview = await open_display("b", offer["subscription"])
    assert preview["control"] is False and "subscription" not in preview
    assert ice.resolve_ice_servers.await_count == 2
    p.conn.screens[offer["subscription"]].ended.set()
    await asyncio.wait_for(asyncio.gather(main, child), 2)
    assert not p.conn.screens


@pytest.mark.parametrize("reason", ["login", "caller", "closed", "control", "duplicate",
                                    "missing", "legacy", "limit", "not_open", "nested"])
def test_preview_never_widens_the_primary_grant(pair, reason):
    root = screen.Screen(pair.caller, login="login", display="a", opened=True, limit=2)
    child = screen.Screen(pair.caller, login="login", limit=2)
    pair.conn.screens.update(main=root, preview=child)
    choice = {"display": "b", "control": False, "parent": "main"}
    if reason == "login":
        child.login = "other"
    if reason == "caller":
        child.caller = uuid4()
    if reason == "closed":
        root.ended.set()
    if reason == "control":
        choice["control"] = True
    if reason == "duplicate":
        choice["display"] = "a"
    if reason == "missing":
        choice["parent"] = "stale"
    if reason == "legacy":
        child.limit = 1
    if reason == "limit":
        root.limit = 1
    if reason == "not_open":
        root.opened = False
    if reason == "nested":
        root.parent = "stale"
    with pytest.raises(ValueError):
        screen._subscribe(pair.conn, "preview", child, choice)
    assert child.parent is None
