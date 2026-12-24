"""WebRTC JSON SDP/ICE signaling relay between viewer WebSocket and sandbox streamer.

Zero video or audio frames pass through the Python API server: this bridge carries
only bounded newline-delimited JSON signaling messages (`config`, `offer`, `answer`,
`ice`, `bye`, `error`) over the provider's authenticated `"screen_signal"` stream.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from contextlib import suppress

from src.platform.sandbox import host_transport

from .relay import relay_signal, turn_servers
from .vnc_bridge import ENDINGS, HEARTBEAT_SECONDS

MAX_SIGNAL_BYTES = 64 * 1024
_READ_CHUNK = 16 * 1024


async def pump_signal_stream(
    websocket,
    stream,
    *,
    initial_config: dict | None = None,
    heartbeat_check: Callable[[], Awaitable[bool]],
    endings: tuple = (),
) -> None:
    """Relay NDJSON WebRTC signaling messages in both directions."""
    if initial_config is not None:
        if "ice_servers" in initial_config:
            servers = turn_servers(initial_config["ice_servers"])
            if not servers:
                return
            initial_config = {**initial_config, "ice_servers": servers}
        encoded = (json.dumps(initial_config, separators=(",", ":")) + "\n").encode("utf-8")
        await stream.write(encoded)

    async def upstream():
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            text = message.get("text")
            if text is None:
                raw = message.get("bytes")
                if not raw:
                    continue
                if len(raw) > MAX_SIGNAL_BYTES:
                    return
                text = raw.decode("utf-8", errors="strict")
            if len(text.encode("utf-8")) > MAX_SIGNAL_BYTES:
                return
            # Validate JSON and re-serialize compactly as single-line NDJSON.
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                continue
            if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
                continue
            payload = relay_signal(payload)
            if payload is None:
                continue
            line = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
            await stream.write(line)

    async def downstream():
        buf = bytearray()
        while chunk := await stream.read(_READ_CHUNK):
            buf.extend(chunk)
            if len(buf) > MAX_SIGNAL_BYTES * 2:
                return
            while (idx := buf.find(b"\n")) != -1:
                line = bytes(buf[:idx]).strip()
                del buf[: idx + 1]
                if not line or len(line) > MAX_SIGNAL_BYTES:
                    continue
                try:
                    text = line.decode("utf-8")
                    parsed = json.loads(text)
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if isinstance(parsed, dict) and isinstance(parsed.get("type"), str):
                    parsed = relay_signal(parsed)
                    if parsed is None:
                        continue
                    await websocket.send_text(json.dumps(parsed, separators=(",", ":")))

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


async def bridge_signal(
    service,
    websocket,
    row: dict,
    *,
    initial_config: dict | None = None,
    heartbeat_check: Callable[[], Awaitable[bool]],
    endings: tuple = (),
) -> None:
    host = service.channel_factory(row)
    transport = host_transport(host)
    stream = None
    try:
        stream = await transport.open_stream(host, "screen_signal")
        await pump_signal_stream(
            websocket,
            stream,
            initial_config=initial_config,
            heartbeat_check=heartbeat_check,
            endings=endings,
        )
    finally:
        if stream is not None:
            with suppress(Exception):
                await stream.close()
        with suppress(Exception):
            await transport.aclose()
