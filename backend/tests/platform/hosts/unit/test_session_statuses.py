"""Unit tests for cross-machine session status validation, broadcaster fan-out, Redis Pub/Sub, and SSE."""

import asyncio
import json
from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.platform.auth.dependencies import get_current_user
from src.platform.hosts import router as hosts_router
from src.platform.hosts.router import (
    get_host_service,
    get_status_broadcaster,
    require_host_devices_enabled,
    router,
)
from src.platform.hosts.service import HostService
from src.platform.hosts.status_events import PUBSUB_CHANNEL, HostStatusBroadcaster

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
DEVICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
FOLDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
NOW = "2026-12-08T01:00:00Z"


class FakeStatusRepo:
    def __init__(self):
        self.calls = []
        self.store = {}  # (device, session_id) -> dict

    def command(self, name, **params):
        self.calls.append((name, params))
        if name == "host_session_status_report":
            key = (params["p_device"], params["p_session_id"])
            existing = self.store.get(key)
            if existing and params["p_revision"] <= existing["revision"]:
                return {"applied": False, "removed": False, **existing}
            if params["p_state"] == "closed":
                self.store.pop(key, None)
                return {
                    "applied": True,
                    "removed": True,
                    "device_id": params["p_device"],
                    "folder_id": params["p_folder"],
                    "session_id": params["p_session_id"],
                    "state": "closed",
                    "revision": params["p_revision"],
                    "occurred_at": params["p_occurred_at"],
                }
            record = {
                "device_id": params["p_device"],
                "folder_id": params["p_folder"],
                "session_id": params["p_session_id"],
                "state": params["p_state"],
                "revision": params["p_revision"],
                "occurred_at": params["p_occurred_at"],
            }
            self.store[key] = record
            return {"applied": True, "removed": False, **record}
        if name == "host_session_status_snapshot":
            applied = []
            for entry in params["p_entries"]:
                key = (params["p_device"], entry["session_id"])
                existing = self.store.get(key)
                if not existing or entry["revision"] > existing["revision"]:
                    record = {"device_id": params["p_device"], **entry}
                    self.store[key] = record
                    applied.append(record)
            removed = []
            if params["p_complete"]:
                keep = {e["session_id"] for e in params["p_entries"]}
                for key in list(self.store):
                    if key[0] == params["p_device"] and key[1] not in keep:
                        gone = self.store.pop(key)
                        removed.append({**gone, "state": "closed", "revision": gone["revision"] + 1})
            return {"complete": params["p_complete"], "applied": applied, "removed": removed}
        if name == "host_session_statuses_list":
            return [{
                "id": DEVICE,
                "name": "Mac A",
                "platform": "darwin",
                "state": "active",
                "online": True,
                "last_seen_at": NOW,
                "sessions": list(self.store.values()),
            }]
        raise KeyError(name)


def make_app(user=None, broadcaster=None, repo=None):
    repo = repo or FakeStatusRepo()
    broadcaster = broadcaster or HostStatusBroadcaster()
    app = FastAPI()
    app.include_router(router)
    signed_in = user or SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: signed_in
    app.dependency_overrides[require_host_devices_enabled] = lambda: None
    app.dependency_overrides[get_host_service] = lambda: HostService(repo)
    app.dependency_overrides[get_status_broadcaster] = lambda: broadcaster
    return app, repo, broadcaster


def test_status_endpoints_reject_titles_paths_prompts_and_non_person_tokens():
    app, repo, _ = make_app()
    client = TestClient(app)

    # Extra fields (title / path / prompt) are strictly forbidden (422).
    for extra in (
        {"title": "Secret task"},
        {"path": "/Users/me/secret"},
        {"prompt": "my api key"},
    ):
        resp = client.post(
            f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
            json={
                "folder_id": FOLDER,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "running",
                "revision": 1,
                "occurred_at": NOW,
                **extra,
            },
        )
        assert resp.status_code == 422

    # Path-like session_id containing `/` is rejected.
    resp = client.post(
        f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
        json={
            "folder_id": FOLDER,
            "session_id": "/Users/me/project/session-1",
            "state": "running",
            "revision": 1,
            "occurred_at": NOW,
        },
    )
    assert resp.status_code == 422

    # Invalid state is rejected.
    resp = client.post(
        f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
        json={
            "folder_id": FOLDER,
            "session_id": "sess-1",
            "state": "unknown",
            "revision": 1,
            "occurred_at": NOW,
        },
    )
    assert resp.status_code == 422
    assert repo.calls == []

    # Anonymous / service_role tokens are rejected with 403 person_required.
    for bad_user in (
        SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=True),
        SimpleNamespace(user_id=OWNER, role="service_role", is_anonymous=False),
    ):
        bad_app, bad_repo, _ = make_app(user=bad_user)
        bad_client = TestClient(bad_app)
        assert bad_client.get("/api/v1/hosts/statuses").status_code == 403
        assert bad_client.get("/api/v1/hosts/statuses/stream").status_code == 403
        assert bad_repo.calls == []


def test_status_endpoints_disabled_when_flag_off():
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    assert client.get("/api/v1/hosts/statuses").status_code == 404
    assert client.get("/api/v1/hosts/statuses/stream").status_code == 404


@pytest.mark.asyncio
async def test_broadcaster_isolates_owners_and_relays_cross_replica_redis_events():
    class FakePubSub:
        def __init__(self, queue):
            self.queue = queue
            self.subscribed = []

        async def subscribe(self, channel):
            self.subscribed.append(channel)

        async def listen(self):
            while True:
                item = await self.queue.get()
                if item is None:
                    return
                yield item

        async def aclose(self):
            pass

    class FakeRedis:
        def __init__(self):
            self.published = []
            self.inbound = asyncio.Queue()
            self.pubsub_obj = FakePubSub(self.inbound)

        def pubsub(self):
            return self.pubsub_obj

        async def publish(self, channel, payload):
            self.published.append((channel, json.loads(payload)))

        async def aclose(self):
            pass

    redis = FakeRedis()
    broadcaster = HostStatusBroadcaster(redis_client=redis)

    owner_stream = broadcaster.subscribe(OWNER)
    other_stream = broadcaster.subscribe(OTHER)
    owner_task = asyncio.create_task(anext(owner_stream))
    other_task = asyncio.create_task(anext(other_stream))
    await asyncio.sleep(0.02)

    # Local publish delivers to OWNER and publishes to Redis, NOT to OTHER.
    await broadcaster.publish_status(OWNER, {"session_id": "s1", "state": "running", "revision": 1})
    first = await asyncio.wait_for(owner_task, timeout=1.0)
    assert first == {"event": "status", "data": {"session_id": "s1", "state": "running", "revision": 1}}
    assert not other_task.done()
    assert len(redis.published) == 1
    assert redis.published[0][0] == PUBSUB_CHANNEL

    # Self-origin Redis echo is ignored; remote-origin Redis message delivers to OTHER!
    await redis.inbound.put({
        "type": "message",
        "data": json.dumps({
            "origin": broadcaster._origin_id,
            "owner_user_id": OTHER,
            "event": "status",
            "data": {"session_id": "echo", "state": "running", "revision": 1},
        }),
    })
    await redis.inbound.put({
        "type": "message",
        "data": json.dumps({
            "origin": "remote-replica-2",
            "owner_user_id": OTHER,
            "event": "device",
            "data": {"device_id": DEVICE, "online": True},
        }),
    })
    received_other = await asyncio.wait_for(other_task, timeout=1.0)
    assert received_other == {"event": "device", "data": {"device_id": DEVICE, "online": True}}

    await redis.inbound.put(None)
    await owner_stream.aclose()
    await other_stream.aclose()
    await broadcaster.shutdown()


@pytest.mark.asyncio
async def test_sse_stream_pushes_status_device_heartbeat_and_reconciles_after_reconnect(monkeypatch):
    monkeypatch.setattr(hosts_router, "SSE_HEARTBEAT_SECONDS", 0.05)
    app, repo, broadcaster = make_app()
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Connect SSE, receive `: connected`, live `status`, live `device`, and `: keepalive`.
        frames = []

        async def publish_soon():
            await asyncio.sleep(0.02)
            r = await client.post(
                f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
                json={
                    "folder_id": FOLDER,
                    "session_id": "s-live",
                    "state": "running",
                    "revision": 1,
                    "occurred_at": NOW,
                },
            )
            assert r.status_code == 200
            await broadcaster.publish_device(OWNER, DEVICE, online=True, occurred_at=NOW)

        producer = asyncio.create_task(publish_soon())
        async with client.stream("GET", "/api/v1/hosts/statuses/stream") as resp:
            assert resp.status_code == 200
            assert resp.headers["content-type"].startswith("text/event-stream")
            event_name = None
            async for line in resp.aiter_lines():
                if line.startswith(":"):
                    frames.append(("comment", line))
                elif line.startswith("event: "):
                    event_name = line[len("event: "):]
                elif line.startswith("data: "):
                    frames.append((event_name, json.loads(line[len("data: "):])))
                    event_name = None
                if (
                    any(k == "status" for k, _ in frames)
                    and any(k == "device" for k, _ in frames)
                    and any(k == "comment" and "keepalive" in v for k, v in frames)
                ):
                    break
        await producer

        assert frames[0] == ("comment", ": connected")
        status_events = [d for k, d in frames if k == "status"]
        device_events = [d for k, d in frames if k == "device"]
        assert status_events[0]["session_id"] == "s-live"
        assert status_events[0]["state"] == "running"
        assert status_events[0]["revision"] == 1
        assert device_events[0]["device_id"] == DEVICE
        assert device_events[0]["online"] is True

        # 2. Client disconnects; while disconnected, Machine A advances s-live to revision 2 (needs_approval).
        r2 = await client.post(
            f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
            json={
                "folder_id": FOLDER,
                "session_id": "s-live",
                "state": "needs_approval",
                "revision": 2,
                "occurred_at": NOW,
            },
        )
        assert r2.status_code == 200

        # 3. Client reconnects: reconciles via GET /api/v1/hosts/statuses first, then receives rev 3 over SSE.
        reconciled = (await client.get("/api/v1/hosts/statuses")).json()["devices"]
        assert reconciled[0]["sessions"][0]["session_id"] == "s-live"
        assert reconciled[0]["sessions"][0]["state"] == "needs_approval"
        assert reconciled[0]["sessions"][0]["revision"] == 2

        async def publish_rev3():
            await asyncio.sleep(0.02)
            r3 = await client.post(
                f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
                json={
                    "folder_id": FOLDER,
                    "session_id": "s-live",
                    "state": "finished",
                    "revision": 3,
                    "occurred_at": NOW,
                },
            )
            assert r3.status_code == 200

        p3 = asyncio.create_task(publish_rev3())
        reconnected_status = None
        async with client.stream("GET", "/api/v1/hosts/statuses/stream") as resp:
            event_name = None
            async for line in resp.aiter_lines():
                if line.startswith("event: "):
                    event_name = line[len("event: "):]
                elif line.startswith("data: ") and event_name == "status":
                    reconnected_status = json.loads(line[len("data: "):])
                    break
        await p3
        assert reconnected_status is not None
        assert reconnected_status["state"] == "finished"
        assert reconnected_status["revision"] == 3
