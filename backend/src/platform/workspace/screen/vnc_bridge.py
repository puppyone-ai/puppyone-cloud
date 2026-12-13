"""Raw binary RFB/VNC WebSocket <-> sandbox provider stream bridge."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import suppress

from src.platform.sandbox import host_transport

from ..errors import WorkspaceError
from ..execution.worker_port import WorkerDisconnected

# Ordinary ways a stream ends; the adapter adds its transport's disconnect type.
ENDINGS = (WorkspaceError, WorkerDisconnected, ConnectionError)

HEARTBEAT_SECONDS = 60
READ_LIMIT = 256 * 1024


async def pump_vnc_stream(
    websocket,
    stream,
    *,
    heartbeat_check: Callable[[], Awaitable[bool]],
    endings: tuple = (),
) -> None:
    """Copy raw RFB bytes in both directions until either side closes or auth expires."""

    async def upstream():
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            data = message.get("bytes")
            if data:
                await stream.write(data)

    async def downstream():
        while data := await stream.read(READ_LIMIT):
            await websocket.send_bytes(data)

    async def heartbeat():
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            if not await heartbeat_check():
                return

    tasks = [asyncio.create_task(job()) for job in (upstream, downstream, heartbeat)]
    all_endings = (*ENDINGS, *endings)
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            error = task.exception()
            if error and not isinstance(error, all_endings):
                raise error
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def bridge_vnc(
    service,
    websocket,
    row: dict,
    *,
    heartbeat_check: Callable[[], Awaitable[bool]],
    endings: tuple = (),
) -> None:
    host = service.channel_factory(row)
    transport = host_transport(host)
    stream = None
    try:
        stream = await transport.open_stream(host, "screen")
        await pump_vnc_stream(
            websocket,
            stream,
            heartbeat_check=heartbeat_check,
            endings=endings,
        )
    finally:
        if stream is not None:
            with suppress(Exception):
                await stream.close()
        with suppress(Exception):
            await transport.aclose()
