"""Multi-instance forwarding and Redis revocation for Cloud Computer reverse tunnels.

Mirrors `platform/hosts/routing.py` (single `device_gateway` process owns all
inbound WebSockets; API workers and agent workers forward over the private
network using `X-PuppyOne-Device-Gateway`), while remaining completely isolated
from `hosts` imports, routes, and database tables.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
from contextlib import suppress

import httpx

from src.config import settings

from .tunnel_auth import _try_normalize_uuid
from .tunnel_gateway import ComputerTunnelGateway, get_computer_tunnel_gateway

logger = logging.getLogger(__name__)

SECRET_HEADER = "X-PuppyOne-Device-Gateway"
REVOCATION_CHANNEL = "puppyone:computers:revoked"
_UNSENDABLE_CLOSE = frozenset({1005, 1006, 1015})
MAX_FORWARDED_MESSAGE = 16 * 1024 * 1024


def gateway_secret_matches(value: str | None) -> bool:
    expected = settings.HOST_GATEWAY_INTERNAL_SECRET
    return bool(expected) and isinstance(value, str) and secrets.compare_digest(value, expected)


def _close_code(code: int | None) -> int:
    if not isinstance(code, int) or code in _UNSENDABLE_CLOSE or not (1000 <= code <= 4999):
        return 1011
    return code


def internal_gateway_ws_url(path: str) -> str:
    base = (settings.HOST_GATEWAY_INTERNAL_URL or "").rstrip("/")
    if not base:
        raise RuntimeError("HOST_GATEWAY_INTERNAL_URL is not configured")
    ws_base = "ws" + base[4:] if base.startswith("http") else base
    return ws_base + path


async def forward_computer_websocket(websocket, path: str) -> None:
    """Forward an inbound Cloud Computer WebSocket from an API worker to `device_gateway`."""
    import websockets
    from websockets.exceptions import ConnectionClosed

    url = internal_gateway_ws_url(path)
    headers = {SECRET_HEADER: settings.HOST_GATEWAY_INTERNAL_SECRET}
    try:
        upstream = await websockets.connect(
            url,
            additional_headers=headers,
            max_size=MAX_FORWARDED_MESSAGE,
            open_timeout=10,
            ping_interval=None,
            proxy=None,
        )
    except Exception as exc:
        logger.warning(
            "computer_tunnel_forward_unavailable",
            extra={"error": type(exc).__name__},
        )
        await websocket.close(code=1013)
        return

    try:
        await websocket.accept()

        async def downstream():
            try:
                async for message in upstream:
                    if isinstance(message, bytes):
                        await websocket.send_bytes(message)
                    else:
                        await websocket.send_text(message)
            except ConnectionClosed:
                pass
            return ("upstream", upstream.close_code)

        async def upstream_from_computer():
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    return ("computer", message.get("code"))
                if message.get("bytes") is not None:
                    await upstream.send(message["bytes"])
                elif message.get("text") is not None:
                    await upstream.send(message["text"])

        tasks = [asyncio.create_task(downstream()), asyncio.create_task(upstream_from_computer())]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await task
        first = next(iter(done))
        side, code = first.result() if not first.exception() else ("upstream", 1011)
        if side == "upstream":
            await websocket.close(code=_close_code(code))
        else:
            await upstream.close(code=_close_code(code) if code not in (None, 1006) else 1000)
    except Exception:
        logger.warning("computer_tunnel_forward_failed")
    finally:
        await upstream.close()


async def publish_computer_revocation(workbench_id: str, generation: str | None = None) -> None:
    """Fence and kick locally, then broadcast deletion or generation change to all gateways."""
    wid = _try_normalize_uuid(workbench_id)
    if wid is None:
        return
    gen = _try_normalize_uuid(generation) if generation is not None else None
    if generation is not None and gen is None:
        return

    # Always revoke process-local fences and kick any connected socket hosted in this process.
    await get_computer_tunnel_gateway().revoke(wid, gen)

    base = (settings.HOST_GATEWAY_INTERNAL_URL or "").rstrip("/")
    if base and settings.HOST_GATEWAY_INTERNAL_SECRET:
        try:
            async with httpx.AsyncClient(
                trust_env=False, timeout=httpx.Timeout(10, connect=3)
            ) as client:
                resp = await client.post(
                    f"{base}/internal/computers/tunnel/{wid}/disconnect",
                    params={"generation": gen} if gen else None,
                    headers={SECRET_HEADER: settings.HOST_GATEWAY_INTERNAL_SECRET},
                )
                if resp.status_code >= 400:
                    logger.warning(
                        "computer_tunnel_revocation_notice_rejected",
                        extra={
                            "workbench_id": wid,
                            "status_code": resp.status_code,
                        },
                    )
        except httpx.HTTPError:
            logger.warning("computer_tunnel_revocation_notice_failed")

    if not settings.NOTIFICATIONS_REDIS_URL:
        return
    import redis.asyncio as redis

    client = redis.from_url(settings.NOTIFICATIONS_REDIS_URL)
    try:
        payload = json.dumps({"workbench_id": wid, "generation": gen})
        await client.publish(REVOCATION_CHANNEL, payload)
    except Exception:
        logger.warning("computer_tunnel_revocation_publish_failed")
    finally:
        await client.aclose()


async def listen_for_computer_revocations(gateway: ComputerTunnelGateway) -> None:
    """Gateway role background listener: fence revoked computers across all API replicas."""
    if not settings.NOTIFICATIONS_REDIS_URL:
        return
    import redis.asyncio as redis

    while True:
        client = redis.from_url(settings.NOTIFICATIONS_REDIS_URL)
        pubsub = client.pubsub()
        try:
            await pubsub.subscribe(REVOCATION_CHANNEL)
            async for message in pubsub.listen():
                if message.get("type") != "message":
                    continue
                raw = message.get("data")
                text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
                try:
                    parsed = json.loads(text)
                    wid = str(parsed["workbench_id"])
                    gen = parsed.get("generation")
                except Exception:
                    continue
                await gateway.revoke(wid, str(gen) if gen else None)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("computer_tunnel_revocation_listener_failed")
            await asyncio.sleep(2)
        finally:
            await pubsub.aclose()
            await client.aclose()
