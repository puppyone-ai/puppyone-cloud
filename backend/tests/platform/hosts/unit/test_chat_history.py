"""Unit tests for owner-only read-only device chat history API (step 17g)."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.platform.auth.dependencies import get_current_user
from src.platform.hosts.router import (
    get_host_service,
    require_host_devices_enabled,
    router,
)
from src.platform.hosts.service import HostService

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER = "11111111-1111-4111-8111-111111111111"
DEVICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
T1 = "2026-12-10T01:00:00.000Z"
T2 = "2026-12-10T01:01:00.000Z"
T3 = "2026-12-10T01:02:00.000Z"


class _SqlError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class FakeChatHistoryRepository:
    """In-memory stand-in mirroring PostgreSQL host_devices + host_chat_record_* checks."""

    def __init__(self, *, owner: str = OWNER, device: str = DEVICE, active: bool = True):
        self.owner = owner
        self.device = device
        self.active = active
        self.sessions: dict[str, dict] = {}
        self.events: dict[str, list[dict]] = {}
        self.calls: list[tuple[str, dict]] = []

    def seed_session(self, session_id: str, **overrides) -> dict:
        row = {
            "id": session_id,
            "workspace_root": "/workspace",
            "provider_id": "puppyone-agent",
            "provider_session_id": None,
            "title": "Untitled",
            "title_source": "default",
            "model": None,
            "selection": {},
            "sandboxed": False,
            "source_scope_id": None,
            "last_state": "completed",
            "last_sequence": 0,
            "created_at": T1,
            "updated_at": T1,
            "archived_at": None,
            "deleted_at": None,
        }
        row.update(overrides)
        self.sessions[session_id] = row
        self.events.setdefault(session_id, [])
        return row

    def append_event(self, session_id: str, event: dict) -> None:
        ev_list = self.events.setdefault(session_id, [])
        ev_list.append(event)
        seq = int(event["sequence"])
        sess = self.sessions[session_id]
        if seq > int(sess["last_sequence"]):
            sess["last_sequence"] = seq
        if event.get("emitted_at", "") > sess["updated_at"]:
            sess["updated_at"] = event["emitted_at"]

    def _require_active_owner(self, p_owner: str, p_device: str) -> None:
        if not self.active or str(p_owner) != self.owner or str(p_device) != self.device:
            raise _SqlError("42501", "host_access_denied")

    def command(self, name: str, **params):
        self.calls.append((name, params))
        if name == "host_device_key":
            self._require_active_owner(params["p_owner"], params["p_device"])
            return {"public_key": "00" * 32, "revision": 1}
        if name == "host_chat_record_sessions_list":
            self._require_active_owner(params["p_owner"], params["p_device"])
            rows = []
            for row in self.sessions.values():
                if not params.get("p_include_deleted") and row.get("deleted_at") is not None:
                    continue
                if not params.get("p_include_archived") and row.get("archived_at") is not None:
                    continue
                root = params.get("p_workspace_root") or ""
                if root and row.get("workspace_root") != root:
                    continue
                provider = params.get("p_provider_id")
                if provider is not None and row.get("provider_id") != provider:
                    continue
                rows.append(dict(row))
            rows.sort(key=lambda r: (r["updated_at"], r["id"]), reverse=True)
            offset = max(int(params.get("p_offset") or 0), 0)
            limit = params.get("p_limit")
            if limit is None:
                return rows[offset:]
            return rows[offset : offset + int(limit)]
        if name == "host_chat_record_events_after":
            self._require_active_owner(params["p_owner"], params["p_device"])
            row = self.sessions.get(params["p_session_id"])
            if row is None or row.get("deleted_at") is not None:
                return None
            root = params.get("p_workspace_root") or ""
            if root and row.get("workspace_root") != root:
                return None
            evs = sorted(self.events.get(params["p_session_id"], []), key=lambda e: int(e["sequence"]))
            return {"session": dict(row), "events": [dict(e) for e in evs if e["sequence"] > params["p_after"]]}
        raise AssertionError(f"unexpected host repo command: {name} {params}")


def _make_client(repo: FakeChatHistoryRepository, *, user=None) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    signed_in = user or SimpleNamespace(
        user_id=OWNER, role="authenticated", is_anonymous=False, session_id=None
    )
    app.dependency_overrides[get_current_user] = lambda: signed_in
    app.dependency_overrides[require_host_devices_enabled] = lambda: None
    app.dependency_overrides[get_host_service] = lambda: HostService(repo)
    return TestClient(app)


def test_owner_lists_sessions_and_reads_incremental_events_without_waking():
    repo = FakeChatHistoryRepository()
    repo.seed_session("s1", title="First chat", provider_id="puppyone-agent", updated_at=T2)
    repo.seed_session("s2", title="Codex chat", provider_id="codex", workspace_root="/alt", updated_at=T3)
    repo.seed_session("s-arch", title="Archived", archived_at=T2, updated_at=T1)
    repo.seed_session("s-del", title="Deleted", deleted_at=T2, updated_at=T3)
    repo.seed_session("s-empty", title="Empty", updated_at=T1)
    repo.append_event(
        "s1",
        {
            "sequence": 1,
            "schema_version": 1,
            "kind": "turn.started",
            "turn_id": "t1",
            "item_id": None,
            "emitted_at": T1,
            "envelope": {"type": "turn.started", "payload": {"prompt": "hi"}},
        },
    )
    repo.append_event(
        "s1",
        {
            "sequence": 2,
            "schema_version": 1,
            "kind": "assistant.delta",
            "turn_id": "t1",
            "item_id": "i1",
            "emitted_at": T2,
            "envelope": {"type": "assistant.delta", "payload": {"delta": "Hello "}},
        },
    )

    client = _make_client(repo)

    # 1. List sessions with filtering & pagination
    resp = client.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions")
    assert resp.status_code == 200, resp.text
    assert [s["id"] for s in resp.json()["sessions"]] == ["s2", "s1", "s-empty"]

    by_provider = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions",
        params={"provider_id": "codex"},
    )
    assert by_provider.status_code == 200
    assert [s["id"] for s in by_provider.json()["sessions"]] == ["s2"]

    with_archived = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions",
        params={"include_archived": "true", "workspace_root": "/workspace"},
    )
    assert with_archived.status_code == 200
    assert [s["id"] for s in with_archived.json()["sessions"]] == ["s1", "s-empty", "s-arch"]

    paged = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions",
        params={"limit": 1, "offset": 1},
    )
    assert paged.status_code == 200
    assert [s["id"] for s in paged.json()["sessions"]] == ["s1"]

    # Negative limit / offset -> 400
    assert (
        client.get(
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions", params={"limit": -1}
        ).status_code
        == 400
    )
    assert (
        client.get(
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions", params={"offset": -1}
        ).status_code
        == 400
    )

    # 2. Read events from after=0
    ev0 = client.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events")
    assert ev0.status_code == 200, ev0.text
    body0 = ev0.json()
    assert body0["session"]["id"] == "s1"
    assert [e["sequence"] for e in body0["events"]] == [1, 2]
    assert body0["last_sequence"] == 2

    # 3. Host appends new events while turn is running; resume with after=2 gets only 3, 4
    repo.append_event(
        "s1",
        {
            "sequence": 3,
            "schema_version": 1,
            "kind": "assistant.delta",
            "turn_id": "t1",
            "item_id": "i1",
            "emitted_at": T3,
            "envelope": {"type": "assistant.delta", "payload": {"delta": "world!"}},
        },
    )
    repo.append_event(
        "s1",
        {
            "sequence": 4,
            "schema_version": 1,
            "kind": "turn.completed",
            "turn_id": "t1",
            "item_id": None,
            "emitted_at": T3,
            "envelope": {"type": "turn.completed", "payload": {"status": "completed"}},
        },
    )
    ev_inc = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events",
        params={"after": 2},
    )
    assert ev_inc.status_code == 200
    body_inc = ev_inc.json()
    assert [e["sequence"] for e in body_inc["events"]] == [3, 4]
    assert body_inc["last_sequence"] == 4
    assert repo.calls[-1] == ("host_chat_record_events_after", {
        "p_owner": OWNER, "p_device": DEVICE, "p_session_id": "s1",
        "p_workspace_root": None, "p_after": 2,
    })

    # 4. Catch-up poll at head returns empty events + last_sequence=4
    ev_head = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events",
        params={"after": 4},
    )
    assert ev_head.status_code == 200
    assert ev_head.json()["events"] == []
    assert ev_head.json()["last_sequence"] == 4

    beyond_head = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events", params={"after": 2**64}
    )
    assert beyond_head.json() == ev_head.json()
    assert repo.calls[-1][1]["p_after"] == 2**63 - 1

    # 5. Session with no events returns last_sequence = 0
    ev_empty = client.get(
        f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s-empty/events"
    )
    assert ev_empty.status_code == 200
    assert ev_empty.json()["events"] == []
    assert ev_empty.json()["last_sequence"] == 0

    # 6. Unknown session or wrong workspace_root -> 404
    assert (
        client.get(
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/missing/events"
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events",
            params={"workspace_root": "/wrong"},
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events",
            params={"after": -1},
        ).status_code
        == 422
    )


def test_non_owner_missing_and_revoked_device_return_consistent_403():
    repo = FakeChatHistoryRepository()
    repo.seed_session("s1", title="Secret")

    # Non-owner human -> 403
    stranger = _make_client(
        repo,
        user=SimpleNamespace(user_id=OTHER, role="authenticated", is_anonymous=False, session_id=None),
    )
    r1 = stranger.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions")
    r2 = stranger.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events")
    assert r1.status_code == 403
    assert r2.status_code == 403
    assert r1.json()["detail"] == r2.json()["detail"] == {"code": "host_access_denied"}

    # Missing device -> same 403 error code
    owner_client = _make_client(repo)
    unknown_device = str(uuid4())
    r_missing = owner_client.get(f"/api/v1/hosts/devices/{unknown_device}/chat-history/sessions")
    assert r_missing.status_code == 403
    assert r_missing.json()["detail"] == {"code": "host_access_denied"}

    # Revoked device -> same 403 error code
    repo.active = False
    r_rev1 = owner_client.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions")
    r_rev2 = owner_client.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events")
    assert r_rev1.status_code == 403
    assert r_rev2.status_code == 403
    assert r_rev1.json()["detail"] == r_rev2.json()["detail"] == {"code": "host_access_denied"}

    # Non-person tokens (anonymous / service_role) -> 403 person_required
    for bad_user in (
        SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=True, session_id=None),
        SimpleNamespace(user_id=OWNER, role="service_role", is_anonymous=False, session_id=None),
    ):
        bad_client = _make_client(repo, user=bad_user)
        resp = bad_client.get(f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions")
        assert (resp.status_code, resp.json()["detail"]) == (403, {"code": "person_required"})


def test_chat_history_routes_are_strictly_read_only():
    repo = FakeChatHistoryRepository()
    client = _make_client(repo)
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        assert (
            client.request(method, f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions").status_code
            == 405
        )
        assert (
            client.request(
                method, f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/s1/events"
            ).status_code
            == 405
        )
