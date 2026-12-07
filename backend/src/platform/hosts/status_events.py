"""Process-local + Redis Pub/Sub broadcaster for cross-machine Agent status SSE.

Mirrors ``src.platform.project.commit_notifications.NotificationManager``:
- When ``NOTIFICATIONS_REDIS_URL`` is configured, publishes ``status`` and
  ``device`` events across API / ``device_gateway`` replicas over Redis Pub/Sub.
- When Redis is absent or unreachable, degrades fail-open to process-local
  in-memory fan-out.
- Redis only accelerates delivery ("fast"); clients always reconcile against
  ``GET /api/v1/hosts/statuses`` on connect, reconnect, and foreground wake so
  missed events are never lost.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import uuid
from collections import defaultdict
from collections.abc import AsyncIterator
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

PUBSUB_CHANNEL = "puppyone:hosts:status_events"
MAX_QUEUE_SIZE = 256


class HostStatusBroadcaster:
    """Owner-scoped SSE event fan-out with optional Redis Pub/Sub backplane."""

    _instance: "HostStatusBroadcaster | None" = None

    def __init__(self, *, redis_client=None):
        self._subscribers: dict[str, set[asyncio.Queue[dict | None]]] = defaultdict(set)
        self._device_subscribers: dict[str, set[asyncio.Queue[dict | None]]] = defaultdict(set)
        self._origin_id = uuid.uuid4().hex
        self._redis = redis_client
        self._injected_redis = redis_client is not None
        self._pubsub_task: asyncio.Task | None = None
        self._pubsub_started = False

    @classmethod
    def get(cls) -> "HostStatusBroadcaster":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    @classmethod
    def reset_for_tests(cls) -> None:
        cls._instance = None

    async def subscribe(
        self,
        owner_user_id: str,
        *,
        client_device_id: str | None = None,
    ) -> AsyncIterator[dict]:
        """Yields ``{"event": "status" | "device", "data": dict}`` frames.

        When ``client_device_id`` is revoked via :meth:`revoke_device`, the
        subscription ends immediately.
        """
        await self._ensure_pubsub_started()
        queue: asyncio.Queue[dict | None] = asyncio.Queue(maxsize=MAX_QUEUE_SIZE)
        self._subscribers[owner_user_id].add(queue)
        dev_key = str(client_device_id).lower() if client_device_id else None
        if dev_key:
            self._device_subscribers[dev_key].add(queue)
        try:
            while True:
                item = await queue.get()
                if item is None:
                    return
                yield item
        finally:
            bucket = self._subscribers.get(owner_user_id)
            if bucket is not None:
                bucket.discard(queue)
                if not bucket:
                    self._subscribers.pop(owner_user_id, None)
            if dev_key:
                dbucket = self._device_subscribers.get(dev_key)
                if dbucket is not None:
                    dbucket.discard(queue)
                    if not dbucket:
                        self._device_subscribers.pop(dev_key, None)

    async def publish_status(self, owner_user_id: str, data: dict) -> None:
        await self._publish_event(owner_user_id, "status", data)

    async def publish_device(
        self,
        owner_user_id: str,
        device_id: str,
        *,
        online: bool,
        window_online: bool | None = None,
        occurred_at: str | None = None,
    ) -> None:
        data: dict = {
            "device_id": str(device_id),
            "online": bool(online),
            "occurred_at": occurred_at or datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        if window_online is not None:
            data["window_online"] = bool(window_online)
        await self._publish_event(owner_user_id, "device", data)

    async def revoke_device(self, device_id: str) -> None:
        """Immediately closes every active SSE stream belonging to ``device_id`` across replicas."""
        await self._ensure_pubsub_started()
        self._close_device_local(device_id)
        await self._publish_redis({
            "origin": self._origin_id,
            "kind": "device_revoked",
            "device_id": str(device_id),
        })

    def _close_device_local(self, device_id: str) -> None:
        dev_key = str(device_id).lower()
        bucket = self._device_subscribers.get(dev_key)
        if not bucket:
            return
        for queue in list(bucket):
            while queue.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(None)

    async def _publish_event(self, owner_user_id: str, event: str, data: dict) -> None:
        await self._ensure_pubsub_started()
        frame = {"event": event, "data": data}
        self._deliver_local(owner_user_id, frame)
        await self._publish_redis({
            "origin": self._origin_id,
            "owner_user_id": owner_user_id,
            "event": event,
            "data": data,
        })

    def _deliver_local(self, owner_user_id: str, frame: dict) -> None:
        bucket = self._subscribers.get(owner_user_id)
        if not bucket:
            return
        for queue in list(bucket):
            if queue.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(frame)

    async def _ensure_pubsub_started(self) -> None:
        if self._pubsub_started:
            return
        self._pubsub_started = True
        if self._injected_redis:
            self._pubsub_task = asyncio.create_task(self._subscriber_loop())
            return
        from src.config import settings

        url = getattr(settings, "NOTIFICATIONS_REDIS_URL", "") or ""
        if not url:
            return
        try:
            import redis.asyncio as aioredis

            self._redis = aioredis.from_url(url, encoding="utf-8", decode_responses=True)
            self._pubsub_task = asyncio.create_task(self._subscriber_loop())
            logger.info("host_status_pubsub_enabled")
        except Exception as exc:  # noqa: BLE001 — fail open to local-only fan-out
            logger.warning("host_status_pubsub_init_failed", extra={"error": type(exc).__name__})
            self._redis = None

    async def _publish_redis(self, message: dict) -> None:
        if not self._redis:
            return
        try:
            await self._redis.publish(PUBSUB_CHANNEL, json.dumps(message))
        except Exception as exc:  # noqa: BLE001 — local delivery already succeeded
            logger.warning("host_status_pubsub_publish_failed", extra={"error": type(exc).__name__})

    async def _subscriber_loop(self) -> None:
        while self._redis is not None:
            pubsub = self._redis.pubsub()
            try:
                await pubsub.subscribe(PUBSUB_CHANNEL)
                async for raw in pubsub.listen():
                    if raw.get("type") != "message":
                        continue
                    data = raw.get("data")
                    if isinstance(data, bytes):
                        data = data.decode("utf-8", errors="ignore")
                    try:
                        parsed = json.loads(data)
                    except (TypeError, ValueError):
                        continue
                    if not isinstance(parsed, dict):
                        continue
                    if parsed.get("origin") == self._origin_id:
                        continue
                    if parsed.get("kind") == "device_revoked" and isinstance(parsed.get("device_id"), str):
                        self._close_device_local(parsed["device_id"])
                        continue
                    owner = parsed.get("owner_user_id")
                    event = parsed.get("event")
                    payload = parsed.get("data")
                    if isinstance(owner, str) and event in ("status", "device") and isinstance(payload, dict):
                        self._deliver_local(owner, {"event": event, "data": payload})
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.warning("host_status_pubsub_listener_retry")
                await asyncio.sleep(2)
            finally:
                with contextlib.suppress(Exception):
                    await pubsub.aclose()

    async def shutdown(self) -> None:
        if self._pubsub_task is not None:
            self._pubsub_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._pubsub_task
            self._pubsub_task = None
        if self._redis is not None and not self._injected_redis:
            with contextlib.suppress(Exception):
                await self._redis.aclose()
            self._redis = None
        self._pubsub_started = False


def get_status_broadcaster() -> HostStatusBroadcaster:
    return HostStatusBroadcaster.get()
