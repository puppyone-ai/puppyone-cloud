"""Unit tests for cross-machine session status validation, caller proof, broadcaster fan-out, Redis Pub/Sub, and SSE."""

import asyncio
import base64
import json
import time
from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.platform.auth.dependencies import get_current_user
from src.platform.hosts import router as hosts_router
from src.platform.hosts.connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    HostConnectionAuth,
    caller_request_message,
)
from src.platform.hosts.router import (
    get_connection_auth,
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
DEVICE_B = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
FOLDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
NOW = "2026-12-08T01:00:00Z"


def _sign(owner: str, device: str, key: Ed25519PrivateKey, scope: str, target: str) -> dict[str, str]:
    ts = int(time.time())
    sig = base64.b64encode(
        key.sign(caller_request_message(owner, UUID(device), scope, target, ts))
    ).decode("ascii")
    return {
        CALLER_DEVICE_HEADER: device,
        CALLER_TIMESTAMP_HEADER: str(ts),
        CALLER_SIGNATURE_HEADER: sig,
    }


class FakeStatusRepo:
    def __init__(self, key_a: Ed25519PrivateKey, key_b: Ed25519PrivateKey):
        self.calls = []
        self.store = {}  # (device, session_id) -> dict
        self.window_online = {DEVICE: True}
        self.keys = {
            (OWNER, DEVICE): key_a.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex(),
            (OWNER, DEVICE_B): key_b.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex(),
        }
        self.revoked: set[str] = set()

    def command(self, name, **params):
        self.calls.append((name, params))
        # host_caller_key: the calling computer (and its sign-in session, unused here).
        if name in ("host_device_key", "host_caller_key"):
            dev = params["p_device"]
            owner = params["p_owner"]
            if dev in self.revoked or (owner, dev) not in self.keys:
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            return {"public_key": self.keys[(owner, dev)]}
        if name == "host_session_status_report":
            key = (params["p_device"], params["p_session_id"])
            existing = self.store.get(key)
            ver = (params["p_generation"], params["p_revision"])
            if existing and ver <= (existing["generation"], existing["revision"]):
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
                    "generation": params["p_generation"],
                    "revision": params["p_revision"],
                    "occurred_at": params["p_occurred_at"],
                }
            record = {
                "device_id": params["p_device"],
                "folder_id": params["p_folder"],
                "session_id": params["p_session_id"],
                "state": params["p_state"],
                "generation": params["p_generation"],
                "revision": params["p_revision"],
                "occurred_at": params["p_occurred_at"],
            }
            self.store[key] = record
            self.window_online[params["p_device"]] = True
            return {"applied": True, "removed": False, **record}
        if name == "host_session_status_snapshot":
            applied = []
            for entry in params["p_entries"]:
                key = (params["p_device"], entry["session_id"])
                existing = self.store.get(key)
                ver = (entry["generation"], entry["revision"])
                if not existing or ver > (existing["generation"], existing["revision"]):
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
            self.window_online[params["p_device"]] = True
            return {"complete": params["p_complete"], "applied": applied, "removed": removed}
        if name == "host_window_lease_renew":
            was = self.window_online.get(params["p_device"], False)
            self.window_online[params["p_device"]] = True
            return {"device_id": params["p_device"], "online": True, "window_online": True, "was_online": was}
        if name == "host_window_lease_close":
            was = self.window_online.get(params["p_device"], False)
            self.window_online[params["p_device"]] = False
            return {"device_id": params["p_device"], "online": True, "window_online": False, "was_online": was}
        if name == "host_session_statuses_list":
            win_on = self.window_online.get(DEVICE, False)
            sessions = [
                {**s, "state": s["state"] if win_on else "app_not_running"}
                for s in self.store.values()
            ]
            return [{
                "id": DEVICE,
                "name": "Mac A",
                "platform": "darwin",
                "state": "active",
                "online": True,
                "window_online": win_on,
                "last_seen_at": NOW,
                "sessions": sessions,
            }]
        raise KeyError(name)


def make_app(user=None, broadcaster=None, repo=None):
    key_a = Ed25519PrivateKey.generate()
    key_b = Ed25519PrivateKey.generate()
    repo = repo or FakeStatusRepo(key_a, key_b)
    broadcaster = broadcaster or HostStatusBroadcaster()
    app = FastAPI()
    app.include_router(router)
    signed_in = user or SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: signed_in
    app.dependency_overrides[require_host_devices_enabled] = lambda: None
    app.dependency_overrides[get_host_service] = lambda: HostService(repo)
    app.dependency_overrides[get_connection_auth] = lambda: HostConnectionAuth(repo)
    app.dependency_overrides[get_status_broadcaster] = lambda: broadcaster
    return app, repo, broadcaster, key_a, key_b


def test_status_endpoints_reject_titles_paths_prompts_spoofing_and_non_person_tokens():
    app, repo, _, key_a, key_b = make_app()
    client = TestClient(app)
    hdrs_a = _sign(OWNER, DEVICE, key_a, "session-status", DEVICE)

    # Extra fields (title / path / prompt) are strictly forbidden (422).
    for extra in (
        {"title": "Secret task"},
        {"path": "/Users/me/secret"},
        {"prompt": "my api key"},
    ):
        resp = client.post(
            f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
            headers=hdrs_a,
            json={
                "folder_id": FOLDER,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "running",
                "generation": 1,
                "revision": 1,
                "occurred_at": NOW,
                **extra,
            },
        )
        assert resp.status_code == 422

    # Path-like session_id containing `/` is rejected.
    resp = client.post(
        f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
        headers=hdrs_a,
        json={
            "folder_id": FOLDER,
            "session_id": "/Users/me/project/session-1",
            "state": "running",
            "generation": 1,
            "revision": 1,
            "occurred_at": NOW,
        },
    )
    assert resp.status_code == 422

    # Invalid state is rejected.
    resp = client.post(
        f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
        headers=hdrs_a,
        json={
            "folder_id": FOLDER,
            "session_id": "sess-1",
            "state": "unknown",
            "generation": 1,
            "revision": 1,
            "occurred_at": NOW,
        },
    )
    assert resp.status_code == 422
    assert repo.calls == []

    # Missing caller device proof -> 401.
    assert client.get("/api/v1/hosts/statuses").status_code == 401
    # Device B attempting to spoof Device A's status -> 403 device_mismatch!
    spoof_hdrs = _sign(OWNER, DEVICE_B, key_b, "session-status", DEVICE)
    spoof = client.post(
        f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
        headers=spoof_hdrs,
        json={
            "folder_id": FOLDER,
            "session_id": "sess-1",
            "state": "running",
            "generation": 1,
            "revision": 1,
            "occurred_at": NOW,
        },
    )
    assert spoof.status_code == 403 and spoof.json()["detail"] == {"code": "device_mismatch"}

    # Anonymous / service_role tokens are rejected with 403 person_required.
    for bad_user in (
        SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=True),
        SimpleNamespace(user_id=OWNER, role="service_role", is_anonymous=False),
    ):
        bad_app, bad_repo, _, _, _ = make_app(user=bad_user)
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
async def test_broadcaster_isolates_owners_relays_redis_and_closes_revoked_device_sse():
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

    owner_stream = broadcaster.subscribe(OWNER, client_device_id=DEVICE_B)
    other_stream = broadcaster.subscribe(OTHER)
    owner_task = asyncio.create_task(anext(owner_stream))
    other_task = asyncio.create_task(anext(other_stream))
    await asyncio.sleep(0.02)

    await broadcaster.publish_status(OWNER, {"session_id": "s1", "state": "running", "generation": 1, "revision": 1})
    first = await asyncio.wait_for(owner_task, timeout=1.0)
    assert first == {"event": "status", "data": {"session_id": "s1", "state": "running", "generation": 1, "revision": 1}}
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
            "data": {"device_id": DEVICE, "online": True, "window_online": True},
        }),
    })
    received_other = await asyncio.wait_for(other_task, timeout=1.0)
    assert received_other == {"event": "device", "data": {"device_id": DEVICE, "online": True, "window_online": True}}

    # Revoking DEVICE_B immediately terminates owner_stream (StopAsyncIteration)!
    next_owner = asyncio.create_task(anext(owner_stream))
    await asyncio.sleep(0.01)
    await broadcaster.revoke_device(DEVICE_B)
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(next_owner, timeout=1.0)

    await redis.inbound.put(None)
    await owner_stream.aclose()
    await other_stream.aclose()
    await broadcaster.shutdown()


@pytest.mark.asyncio
async def test_sse_stream_pushes_status_device_heartbeat_and_reconciles_after_reconnect(monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "")
    monkeypatch.setattr(hosts_router, "SSE_HEARTBEAT_SECONDS", 0.01)
    app, _repo, broadcaster, key_a, key_b = make_app()

    # ASGITransport buffers the whole response. Publish only after two actual idle
    # heartbeats, then end the stream via device revocation, not a timing race.
    async def observe_stream(scope, receive, send):
        idle = 0

        async def observe(message):
            nonlocal idle
            await send(message)
            if message.get("body") == b": keepalive\n\n":
                idle += 1
                if idle == 2:
                    await publish_after_idle()
                    await broadcaster.revoke_device(DEVICE_B)

        await app(scope, receive, observe)

    transport = httpx.ASGITransport(app=observe_stream)
    async with asyncio.timeout(5), httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        frames = []

        async def publish_after_idle():
            r = await client.post(
                f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
                headers=_sign(OWNER, DEVICE, key_a, "session-status", DEVICE),
                json={
                    "folder_id": FOLDER,
                    "session_id": "s-live",
                    "state": "running",
                    "generation": 1,
                    "revision": 1,
                    "occurred_at": NOW,
                },
            )
            assert r.status_code == 200
            await broadcaster.publish_device(OWNER, DEVICE, online=True, window_online=True, occurred_at=NOW)

        async with client.stream(
            "GET",
            "/api/v1/hosts/statuses/stream",
            headers=_sign(OWNER, DEVICE_B, key_b, "statuses-stream", "*"),
        ) as resp:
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
        assert frames[:3] == [("comment", ": connected"), ("comment", ": keepalive"), ("comment", ": keepalive")]
        assert not broadcaster._subscribers and not broadcaster._device_subscribers
        status_events = [d for k, d in frames if k == "status"]
        device_events = [d for k, d in frames if k == "device"]
        assert status_events[0]["session_id"] == "s-live"
        assert status_events[0]["state"] == "running"
        assert status_events[0]["generation"] == 1
        assert status_events[0]["revision"] == 1
        assert device_events[0]["device_id"] == DEVICE
        assert device_events[0]["online"] is True
        assert device_events[0]["window_online"] is True

        # While disconnected, Machine A restarts (generation 1 -> 2, revision resets to 1).
        r2 = await client.post(
            f"/api/v1/hosts/devices/{DEVICE}/sessions/status",
            headers=_sign(OWNER, DEVICE, key_a, "session-status", DEVICE),
            json={
                "folder_id": FOLDER,
                "session_id": "s-live",
                "state": "needs_approval",
                "generation": 2,
                "revision": 1,
                "occurred_at": NOW,
            },
        )
        assert r2.status_code == 200 and r2.json()["applied"] is True

        reconciled = (
            await client.get("/api/v1/hosts/statuses", headers=_sign(OWNER, DEVICE_B, key_b, "statuses", "*"))
        ).json()["devices"]
        assert reconciled[0]["sessions"][0]["session_id"] == "s-live"
        assert reconciled[0]["sessions"][0]["state"] == "needs_approval"
        assert reconciled[0]["sessions"][0]["generation"] == 2
        assert reconciled[0]["sessions"][0]["revision"] == 1

        # Graceful Window close projects app_not_running without deleting the row.
        closed = await client.delete(
            f"/api/v1/hosts/devices/{DEVICE}/window/heartbeat",
            headers=_sign(OWNER, DEVICE, key_a, "window-offline", DEVICE),
        )
        assert closed.status_code == 200 and closed.json()["window_online"] is False
        after_close = (
            await client.get("/api/v1/hosts/statuses", headers=_sign(OWNER, DEVICE_B, key_b, "statuses", "*"))
        ).json()["devices"]
        assert after_close[0]["online"] is True
        assert after_close[0]["window_online"] is False
        assert after_close[0]["sessions"][0]["state"] == "app_not_running"
