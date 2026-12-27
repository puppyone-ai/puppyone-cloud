"""Device-scoped screen negotiation. Only SDP/ICE travels on the Host socket.

The one-shot selection ticket lives on one authenticated WebSocket and the
current DeviceConnection, so it cannot cross workers, owners or reconnects.
Closing either side stops renewal. Media requires a TURN relay.
"""

import asyncio
import json
import secrets
from contextlib import suppress
from dataclasses import dataclass, field
from uuid import UUID, uuid4

from fastapi import WebSocketDisconnect

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.workspace.desktop_access import personal_screen_entitled
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.screen.relay import relay_signal

from .connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    caller_key,
    sign_in_session,
)
from .rollout import disabled_for
from .socket_auth import is_person, token_from
from .socket_auth import personal_pair as _personal

MAX_SIGNAL = 65536
LEASE = 8
MAX_DISPLAYS = 4


@dataclass
class Screen:
    caller: UUID
    login: str | None = None
    parent: str | None = None
    display: str | None = None
    limit: int = 1
    opened: bool = False
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(64))
    ended: asyncio.Event = field(default_factory=asyncio.Event)


def _subscribe(conn, stream, session, choice):
    """Reserve a distinct display before the next await. Never inherit control."""
    parent = choice.get("parent")
    if parent is not None:
        root = conn.screens.get(parent) if isinstance(parent, str) else None
        if (
            root is None
            or parent == stream
            or not root.opened
            or root.ended.is_set()
            or root.parent is not None
            or root.caller != session.caller
            or not session.login
            or root.login != session.login
            or choice["control"]
            or session.limit <= 1
        ):
            raise ValueError("Invalid screen subscription")
        active = [s for s in conn.screens.values() if s.parent == parent]
        displays = {root.display, *(s.display for s in active)}
        if choice["display"] in displays or len(active) + 1 >= root.limit:
            raise ValueError("Duplicate or excess display")
        session.parent = parent
    session.display = choice["display"]


def receive_screen(connection, frame):
    if frame.get("type") != "screen":
        return False
    session = connection.screens.get(str(frame.get("stream")))
    if session:
        data = frame.get("data")
        if not isinstance(data, dict) or session.queue.full() or len(json.dumps(data)) > MAX_SIGNAL:
            session.ended.set()
        else:
            session.queue.put_nowait(data)
    return True


def end_screens(connection, caller=None):
    for session in connection.screens.values():
        if caller is None or session.caller == caller:
            session.ended.set()


async def _read(ws):
    text = await ws.receive_text()
    if len(text.encode()) > MAX_SIGNAL:
        raise ValueError()
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError()
    return data


async def _relay(ws, conn, stream, session, owner, current, authorized):
    from src.platform.workspace.screen.ice import resolve_screen_relays

    async def send(data):
        if not current():
            raise ValueError()
        await asyncio.wait_for(conn.send({"type": "screen", "stream": stream, "data": data}), 4)

    await send({"type": "probe", "version": 1})
    async with asyncio.timeout(12):
        caps = await session.queue.get()
        if caps.get("type") == "error":
            await ws.send_json(caps)
            return
        if (
            caps.get("type") != "displays"
            or not isinstance(caps.get("displays"), list)
            or not 1 <= len(caps["displays"]) <= 64
            or any(
                not isinstance(d, dict)
                or not isinstance(d.get("id"), str)
                or not d["id"].strip() or len(d["id"]) > 256
                for d in caps["displays"]
            )
            or len({d["id"] for d in caps["displays"]}) != len(caps["displays"])
        ):
            raise ValueError()
        if "screen.control" in disabled_for(owner):
            caps = {**caps, "control": False}
        # The old Host and clients can always negotiate a single screen.
        limit = caps.get("max_displays")
        if session.login and type(limit) is int and limit > 1:
            session.limit = min(MAX_DISPLAYS, limit, len(caps["displays"]))
        caps = {**caps, "max_displays": session.limit}
        ticket = secrets.token_urlsafe(32)
        await ws.send_json({**caps, "ticket": ticket})
        # Exactly one redemption, on this connection only.
        choice = await _read(ws)
        disabled = disabled_for(owner)
        if (
            choice.get("type") != "select"
            or choice.get("ticket") != ticket
            or choice.get("display") not in [d["id"] for d in caps["displays"]]
            or not isinstance(choice.get("control"), bool)
            or "screen" in disabled
            or (choice["control"] and (caps.get("control") is not True or "screen.control" in disabled))
        ):
            raise ValueError()
        _subscribe(conn, stream, session, choice)
        # A ticket is not a lease. Membership may change while choosing a display.
        if not await run_blocking(authorized):
            return
        ice = await resolve_screen_relays(user_id=owner)
        if not ice:
            await ws.send_json({"type": "error", "code": "relay_unavailable"})
            return
        await send(
            {
                "type": "open",
                "display": choice["display"],
                "control": choice["control"],
                "ice_servers": ice,
                **({"parent": session.parent} if session.parent else {}),
            }
        )
        accepted = await session.queue.get()
        if accepted.get("type") != "opened":
            await ws.send_json({"type": "error", "code": accepted.get("code", "unavailable")})
            return
        if not current():
            return
        session.opened = True
        await ws.send_json({
            "type": "session", "ice_servers": ice,
            "display": session.display, "control": choice["control"],
            **({"subscription": stream} if not session.parent and session.limit > 1 else {}),
        })

    async def upstream():
        offered = False
        for _ in range(128):
            data = await _read(ws)
            if data.get("type") == "offer" and not offered and isinstance(data.get("sdp"), str):
                offered = True
            elif data.get("type") != "ice" or not isinstance(data.get("candidate"), str):
                return
            if (filtered := relay_signal(data)) is not None:
                await send(filtered)

    async def downstream():
        for _ in range(128):
            data = await session.queue.get()
            if data.get("type") not in ("ready", "answer", "ice", "error"):
                return
            if (filtered := relay_signal(data)) is not None:
                await ws.send_json(filtered)
            if data["type"] == "error":
                return

    async def renew():
        while current():
            await asyncio.sleep(LEASE)
            disabled = disabled_for(owner)
            if "screen" in disabled or (choice["control"] and "screen.control" in disabled):
                return
            if not await asyncio.wait_for(run_blocking(authorized), LEASE):
                return
            await send({"type": "renew"})

    tasks = [asyncio.create_task(f()) for f in (upstream, downstream, renew)]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def serve_screen(gateway, ws, device, authenticate):
    token, protocol = token_from(ws)
    try:
        user = await run_blocking(authenticate, token) if token else None
        if not is_person(user):
            raise ValueError()
        owner = str(user.user_id)
        address = (ws.headers.get(CALLER_DEVICE_HEADER) or "").strip()
        caller = await run_blocking(
            gateway.authentication.verify_caller,
            owner,
            address,
            ws.headers.get(CALLER_TIMESTAMP_HEADER),
            ws.headers.get(CALLER_SIGNATURE_HEADER),
            scope="screen",
            target=str(device),
            session_id=getattr(user, "session_id", None),
        )
        if caller == device or not await run_blocking(_personal, owner, caller, device):
            raise ValueError()
    except Exception:
        await ws.close(code=1008)
        return
    await ws.accept(subprotocol=protocol)
    if "screen" in disabled_for(owner):
        await ws.send_json({"type": "error", "code": "disabled"})
        await ws.close(code=1008)
        return
    conn = gateway.connections.get(device)
    if not conn or conn.closed or conn.owner != owner:
        await ws.close(code=4003)
        return
    if len(conn.screens) >= MAX_DISPLAYS:
        await ws.send_json({"type": "error", "code": "busy"})
        await ws.close(code=1013)
        return
    # Before forwarding even a display probe, and before issuing TURN credentials.
    try:
        entitled = await asyncio.wait_for(run_blocking(personal_screen_entitled, owner), LEASE)
    except (WorkspaceError, TimeoutError):
        await ws.send_json({"type": "error", "code": "desktop_entitlement_unavailable"})
        await ws.close(code=1013)
        return
    if not entitled:
        member = settings.SCREEN_ADMISSION == "membership"
        await ws.send_json({"type": "error", "code": "disabled" if member else "desktop_plan_required"})
        await ws.close(code=1008 if member else 4402)
        return
    if gateway.connections.get(device) is not conn or conn.closed:
        await ws.close(code=4003)
        return
    if len(conn.screens) >= MAX_DISPLAYS:
        await ws.send_json({"type": "error", "code": "busy"})
        await ws.close(code=1013)
        return
    stream = str(uuid4())
    session = conn.screens[stream] = Screen(caller, login=sign_in_session(getattr(user, "session_id", None)))

    def current():
        return (
            gateway.connections.get(device) is conn
            and not conn.closed
            and not session.ended.is_set()
            and (session.parent is None or session.parent in conn.screens)
        )

    def authorized():
        # Revalidate the sign-in and both devices. Never replay the original
        # timestamped proof beyond its clock window.
        person = authenticate(token)
        if not is_person(person) or str(person.user_id) != owner:
            return False
        session_id = sign_in_session(getattr(person, "session_id", None))
        record = caller_key(gateway.authentication.repository, owner, address, caller, session_id)
        return bool(record) and _personal(owner, caller, device) and personal_screen_entitled(owner)

    relay = asyncio.create_task(_relay(ws, conn, stream, session, owner, current, authorized))
    stop = asyncio.create_task(session.ended.wait())
    try:
        done, _ = await asyncio.wait([relay, stop], return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (
        ValueError,
        KeyError,
        TypeError,
        WebSocketDisconnect,
        TimeoutError,
        RuntimeError,
        WorkspaceError,
    ):
        pass
    finally:
        conn.screens.pop(stream, None)
        for other in conn.screens.values():
            if other.parent == stream:
                other.ended.set()
        stop.cancel()
        relay.cancel()
        await asyncio.gather(stop, relay, return_exceptions=True)
        with suppress(Exception):
            await asyncio.wait_for(
                conn.send({"type": "screen", "stream": stream, "data": {"type": "close"}}), 2
            )
        with suppress(Exception):
            await ws.close()
