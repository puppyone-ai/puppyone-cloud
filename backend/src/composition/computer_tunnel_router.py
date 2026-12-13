"""FastAPI routers for Cloud Computer reverse tunnels (completely separate from `/api/v1/hosts`).

Lives in `src.composition` so `src.platform.sandbox` stays completely free of FastAPI /
Starlette imports while keeping the Cloud Computer inbound gateway isolated from `hosts`.

- `api_router`: mounted on `src.main:app`. Serves `/api/v1/computers/tunnel/connect`
  locally in dev/test, or forwards transparently to `device_gateway` over the
  private network when `HOST_GATEWAY_INTERNAL_URL` is configured.
- `gateway_router`: mounted on the `device_gateway` process. Owns the live computer
  WebSockets on `/api/v1/computers/tunnel/connect` and exposes internal-secret
  endpoints for API/agent workers to open multiplexed streams or disconnect a
  revoked computer.
"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, WebSocket, WebSocketDisconnect

from src.config import settings
from src.platform.sandbox.transport.tunnel_gateway import (
    ComputerTunnelGateway,
    get_computer_tunnel_gateway,
)
from src.platform.sandbox.transport.tunnel_routing import (
    SECRET_HEADER,
    forward_computer_websocket,
    gateway_secret_matches,
)

api_router = APIRouter(tags=["computer-tunnel"])
gateway_router = APIRouter(tags=["computer-tunnel-gateway"])


def _require_internal_secret(
    secret: str | None = Header(default=None, alias=SECRET_HEADER),
) -> None:
    if not gateway_secret_matches(secret):
        raise HTTPException(404, "Not found")


def _forwarding_enabled() -> bool:
    return bool((settings.HOST_GATEWAY_INTERNAL_URL or "").strip())


@api_router.websocket("/api/v1/computers/tunnel/connect")
async def api_connect_computer(websocket: WebSocket):
    """Inbound outbound-dialed WebSocket from a Cloud Computer."""
    if _forwarding_enabled():
        await forward_computer_websocket(websocket, "/api/v1/computers/tunnel/connect")
        return
    await get_computer_tunnel_gateway().connected(websocket)


@gateway_router.websocket("/api/v1/computers/tunnel/connect")
async def gateway_connect_computer(websocket: WebSocket):
    """Gateway-owned inbound WebSocket from a Cloud Computer."""
    await get_computer_tunnel_gateway().connected(websocket)


@gateway_router.websocket("/internal/computers/tunnel/stream")
async def gateway_internal_stream(websocket: WebSocket):
    """Internal-only WebSocket allowing API / agent workers to open one multiplexed stream."""
    if not gateway_secret_matches(websocket.headers.get(SECRET_HEADER)):
        await websocket.close(code=4003)
        return
    await websocket.accept()
    stream = None
    try:
        spec = await asyncio.wait_for(websocket.receive_json(), 10.0)
        if not isinstance(spec, dict):
            await websocket.send_json({"type": "error", "error": "invalid_stream_spec"})
            await websocket.close(code=4003)
            return
        workbench_id = str(UUID(str(spec.get("workbench_id") or "")))
        generation = str(UUID(str(spec.get("generation") or "")))
        kind = str(spec.get("kind") or "channel")
        service = spec.get("service")
        command = spec.get("command")
        if not isinstance(command, list) or not command:
            await websocket.send_json({"type": "error", "error": "missing_command"})
            await websocket.close(code=4003)
            return
        connect_timeout = float(spec.get("connect_timeout", 15.0))
        open_timeout = float(spec.get("open_timeout", 15.0))
        gw: ComputerTunnelGateway = get_computer_tunnel_gateway()
        stream = await gw.open_stream(
            workbench_id,
            generation,
            kind=kind,
            command=[str(c) for c in command],
            service=str(service) if service is not None else None,
            connect_timeout=connect_timeout,
            open_timeout=open_timeout,
        )
        await websocket.send_json({"type": "ready"})

        async def to_computer():
            while True:
                msg = await websocket.receive()
                if msg.get("type") == "websocket.disconnect":
                    return
                raw = msg.get("bytes")
                if raw is None and msg.get("text") is not None:
                    raw = msg["text"].encode("utf-8")
                if raw:
                    await stream.write(raw)

        async def from_computer():
            while True:
                chunk = await stream.read(65536)
                if not chunk:
                    return
                await websocket.send_bytes(chunk)

        tasks = [asyncio.create_task(to_computer()), asyncio.create_task(from_computer())]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await task
        for task in done:
            with suppress(asyncio.CancelledError, WebSocketDisconnect, Exception):
                task.result()
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    except Exception as exc:
        with suppress(Exception):
            await websocket.send_json({"type": "error", "error": type(exc).__name__})
    finally:
        if stream is not None:
            with suppress(Exception):
                await stream.close()
        with suppress(Exception):
            await websocket.close()


@gateway_router.post(
    "/internal/computers/tunnel/{workbench_id}/disconnect",
    dependencies=[Depends(_require_internal_secret)],
    include_in_schema=False,
)
async def gateway_disconnect_computer(
    workbench_id: UUID,
    generation: UUID | None = Query(default=None),
):
    count = await get_computer_tunnel_gateway().revoke(
        str(workbench_id),
        str(generation) if generation is not None else None,
    )
    return {"disconnected": count}
