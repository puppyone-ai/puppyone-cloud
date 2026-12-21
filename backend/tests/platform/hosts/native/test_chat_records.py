"""Native PostgreSQL 17 + PostgREST tests for a cloud computer's chat records.

A headless PuppyOne Host on a cloud computer keeps its Agents' chat records in
the Cloud (ADR-026: the record lives where the Agent runs). Every request is
signed by the computer's device key; no person is signed in on it. These tests
speak the same contract as the desktop client (`RemoteChatRecords` in
puppyone `core/agent/src/agent/storage/remote_chat_records.rs`) and mirror the
local `chats.sqlite` semantics: create is an upsert, `sandboxed` is only ever
raised, events are append-only with idempotent replays.
"""

import base64
import hashlib
import json
import time
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

from src.platform.hosts.chat_records import OWNER_HEADER, RECORDS_SCOPE, records_target
from src.platform.hosts.connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    caller_request_message,
)
from tests.platform.hosts.native.support import register_device as _register
from tests.platform.hosts.native.support import users

# One Built-in Agent turn exactly as a headless Host sent it (captured from
# puppyone `host/app/src/host/serve_agent_tests.rs` with
# PUPPYONE_HOST_RECORDS_WIRE set; the temporary workspace path normalised).
HOST_TURN_WIRE = Path(__file__).parent / "fixtures" / "puppyone_agent_turn_wire.json"

T1 = "2026-12-10T01:00:00.000Z"
T2 = "2026-12-10T01:01:00.000Z"
T3 = "2026-12-10T01:02:00.000Z"
T4 = "2026-12-10T01:03:00.000Z"


class Computer:
    """A headless Host: signs each request with its device key, as the desktop client does."""

    def __init__(self, client, owner, device, key):
        self.client, self.owner, self.device, self.key = client, owner, device, key
        self.base = f"/api/v1/hosts/devices/{device}/chat-records"

    def call(self, method, route, body=None, params=None, *, base=None, owner=None, key=None,
             sign_body=None, timestamp=None):
        path = (base or self.base) + route
        if params:
            path += "?" + urlencode(params)
        content = b"" if body is None else json.dumps(body).encode()
        signed = content if sign_body is None else sign_body
        ts = int(time.time() if timestamp is None else timestamp)
        signer = owner or self.owner
        signature = (key or self.key).sign(caller_request_message(
            signer, self.device, RECORDS_SCOPE, records_target(method, path, signed), ts))
        headers = {
            CALLER_DEVICE_HEADER: str(self.device),
            CALLER_TIMESTAMP_HEADER: str(ts),
            CALLER_SIGNATURE_HEADER: base64.b64encode(signature).decode(),
            OWNER_HEADER: signer,
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        return self.client.request(method, path, content=content or None, headers=headers)


def _session(session_id, *, root="/workspace", provider="codex", updated=T1, **extra):
    row = {
        "id": session_id,
        "workspace_root": root,
        "provider_id": provider,
        "provider_session_id": None,
        "title": "Untitled",
        "title_source": "default",
        "model": None,
        "selection": {},
        "sandboxed": False,
        "source_scope_id": None,
        "last_state": "idle",
        "last_sequence": 0,
        "created_at": T1,
        "updated_at": updated,
        "archived_at": None,
        "deleted_at": None,
    }
    row.update(extra)
    return row


def _event(kind, emitted_at, *, turn=None, item=None, text="hello"):
    return {
        "schema_version": 1,
        "kind": kind,
        "turn_id": turn,
        "item_id": item,
        "emitted_at": emitted_at,
        "envelope": {"kind": kind, "text": text},
    }


def test_records_tables_are_service_only(database, repository):
    for table in ("host_chat_record_sessions", "host_chat_record_events"):
        assert database.sql(
            f"SELECT relrowsecurity FROM pg_class WHERE oid='public.{table}'::regclass;") == "t", table
        for role in ("anon", "authenticated", "service_role"):
            assert database.sql(
                f"SELECT has_table_privilege('{role}','public.{table}','SELECT');") == "f", (table, role)


def test_custom_chat_title_survives_late_updates_and_event_append(api, database):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)
    path = "/sessions/s1"
    assert host.call("PUT", path, _session("s1")).status_code == 200
    custom = {"title": "My chat", "title_source": "custom"}
    assert host.call("PATCH", path, custom).status_code == 200
    assert host.call("PUT", path, _session("s1")).status_code == 200
    assert host.call("PATCH", path, {"title": "First prompt"}).status_code == 200
    assert host.call("PATCH", path, {"title_source": "provisional"}).status_code == 200
    assert host.call("POST", path + "/events", {
        "start_sequence": 1, "events": [_event("turn.started", T2, turn="t1")],
        "session_patch": {"title": "Late summary", "title_source": "auto", "last_state": "running"},
    }).status_code == 200
    row = host.call("GET", path).json()
    assert (row["title"], row["title_source"], row["last_state"]) == ("My chat", "custom", "running")
    assert host.call("PATCH", path, dict(custom, title="New name")).status_code == 200
    assert host.call("GET", path).json()["title"] == "New name"


def test_a_cloud_computer_keeps_its_chat_records_in_the_cloud(api, database):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)

    created = host.call("PUT", "/sessions/s1", _session("s1"))
    assert created.status_code == 200, created.text
    assert created.json()["id"] == "s1"

    # Events are numbered from 1 and append-only.
    first = [_event("turn.started", T2, turn="t1"), _event("item.completed", T2, turn="t1", item="i1")]
    appended = host.call("POST", "/sessions/s1/events",
                         {"start_sequence": 1, "events": first, "session_patch": None})
    assert appended.status_code == 200, appended.text
    assert appended.json() == {"last_sequence": 2}

    # A retry of what is already there is accepted and changes nothing.
    again = host.call("POST", "/sessions/s1/events",
                      {"start_sequence": 1, "events": first, "session_patch": None})
    assert again.json() == {"last_sequence": 2}

    # A retry that overlaps and extends appends only the new tail; the patch lands too.
    tail = [first[1], _event("turn.completed", T3, turn="t1")]
    extended = host.call("POST", "/sessions/s1/events", {
        "start_sequence": 2, "events": tail,
        "session_patch": {"last_state": "finished", "title": "Fix the build", "title_source": "agent"},
    })
    assert extended.json() == {"last_sequence": 3}

    # A different event at a taken number, or a gap, is refused.
    changed = host.call("POST", "/sessions/s1/events", {
        "start_sequence": 3, "events": [_event("turn.completed", T3, turn="t1", text="other")]})
    assert changed.status_code == 409, changed.text
    gap = host.call("POST", "/sessions/s1/events",
                    {"start_sequence": 5, "events": [_event("turn.started", T4)]})
    assert gap.status_code == 409, gap.text
    assert host.call("POST", "/sessions/s1/events",
                     {"start_sequence": 0, "events": []}).status_code == 400

    session = host.call("GET", "/sessions/s1").json()
    assert session["last_sequence"] == 3
    assert session["last_state"] == "finished"
    assert session["title"] == "Fix the build"
    assert session["updated_at"] == T3

    loaded = host.call("GET", "/sessions/s1/events").json()
    assert loaded["session"]["id"] == "s1"
    assert [(e["sequence"], e["kind"], e["turn_id"], e["item_id"]) for e in loaded["events"]] == [
        (1, "turn.started", "t1", None),
        (2, "item.completed", "t1", "i1"),
        (3, "turn.completed", "t1", None),
    ]
    assert loaded["events"][0]["envelope"] == {"kind": "turn.started", "text": "hello"}
    assert loaded["events"][0]["emitted_at"] == T2

    # The wrong workspace root, or an unknown session, is not found.
    assert host.call("GET", "/sessions/s1", params={"workspace_root": "/other"}).status_code == 404
    assert host.call("GET", "/sessions/s1/events",
                     params={"workspace_root": "/workspace"}).status_code == 200
    assert host.call("GET", "/sessions/missing").status_code == 404
    assert host.call("POST", "/sessions/missing/events",
                     {"start_sequence": 1, "events": []}).status_code == 404
    assert host.call("PATCH", "/sessions/missing", {"title": "x"}).status_code == 404


def test_sessions_are_listed_newest_first_and_found_by_their_provider_session(api, database):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)

    host.call("PUT", "/sessions/old", _session("old", updated=T1))
    host.call("PUT", "/sessions/mid", _session("mid", updated=T2, provider="claude",
                                               provider_session_id="native-1"))
    host.call("PUT", "/sessions/new", _session("new", updated=T3, root="/elsewhere"))

    listed = lambda **params: [row["id"] for row in host.call(  # noqa: E731
        "GET", "/sessions", params=params or None).json()["sessions"]]
    assert listed() == ["new", "mid", "old"]
    assert listed(workspace_root="/workspace") == ["mid", "old"]
    assert listed(provider_id="claude") == ["mid"]
    assert listed(limit=1, offset=1) == ["mid"]

    found = host.call("GET", "/provider-sessions/claude/native-1")
    assert found.status_code == 200 and found.json()["id"] == "mid"
    assert host.call("GET", "/provider-sessions/claude/native-2").status_code == 404

    # Archived sessions leave the list unless asked for; deleted ones leave everything.
    assert host.call("POST", "/sessions/old/archive", {"archived_at": T4}).status_code == 200
    assert listed() == ["new", "mid"]
    assert listed(include_archived="true") == ["new", "mid", "old"]
    assert host.call("POST", "/sessions/mid/delete", {"deleted_at": T4}).status_code == 200
    assert host.call("GET", "/sessions/mid").status_code == 404
    assert host.call("GET", "/provider-sessions/claude/native-1").status_code == 404
    assert listed(include_archived="true") == ["new", "old"]
    assert listed(include_archived="true", include_deleted="true") == ["new", "mid", "old"]

    # Purging removes the session and its events for good.
    host.call("POST", "/sessions/new/events", {"start_sequence": 1, "events": [_event("x", T4)]})
    assert host.call("DELETE", "/sessions/new").status_code == 204
    assert host.call("GET", "/sessions/new").status_code == 404
    assert database.sql(
        f"SELECT count(*) FROM public.host_chat_record_events WHERE device_id='{device}' "
        "AND session_id='new';") == "0"


def test_writing_a_session_again_keeps_what_it_knew(api, database):
    """Create is the local store's upsert; a patch's absent key changes nothing, null clears."""
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)

    host.call("PUT", "/sessions/s1", _session("s1", title="First", model="gpt-5", sandboxed=True,
                                              provider_session_id="native", updated=T2))
    rewritten = host.call("PUT", "/sessions/s1", _session("s1", title="", model=None, sandboxed=False,
                                                          updated=T1, last_state="running")).json()
    assert rewritten["title"] == "First"
    assert rewritten["model"] == "gpt-5"
    assert rewritten["sandboxed"] is True
    assert rewritten["provider_session_id"] == "native"
    assert rewritten["updated_at"] == T2
    assert rewritten["last_state"] == "running"

    patched = host.call("PATCH", "/sessions/s1", {"sandboxed": False, "model": None,
                                                 "selection": {"effort": "high"}})
    assert patched.status_code == 200, patched.text
    row = host.call("GET", "/sessions/s1").json()
    assert row["sandboxed"] is True
    assert row["model"] is None
    assert row["selection"] == {"effort": "high"}
    assert row["title"] == "First"
    # Columns the record does not have are refused.
    assert host.call("PATCH", "/sessions/s1", {"owner": "someone"}).status_code == 422


def test_only_the_signing_computer_reaches_its_records(api, database):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    device, key = _register(client, actor, owner, name="Cloud A")
    other_device, other_key = _register(client, actor, owner, name="Cloud B")
    host = Computer(client, owner, device, key)
    other = Computer(client, owner, other_device, other_key)
    assert host.call("PUT", "/sessions/s1", _session("s1")).status_code == 200

    # Another computer of the same owner cannot read or write this computer's records.
    crossed = other.call("GET", "/sessions/s1", base=host.base)
    assert (crossed.status_code, crossed.json()["detail"]) == (403, {"code": "device_mismatch"})
    # Its own records are its own.
    assert other.call("GET", "/sessions/s1").status_code == 404

    # Naming another account fails the signature check against that account.
    claimed = host.call("GET", "/sessions/s1", owner=stranger)
    assert claimed.status_code == 403, claimed.text

    # A signature by another key, over another body, or too old is refused.
    assert host.call("GET", "/sessions/s1", key=other_key).status_code == 401
    tampered = host.call("PATCH", "/sessions/s1", {"title": "evil"},
                         sign_body=json.dumps({"title": "fine"}).encode())
    assert tampered.status_code == 401
    assert host.call("GET", "/sessions/s1", timestamp=time.time() - 3600).status_code == 401
    assert host.call("GET", "/sessions/s1").json()["title"] == "Untitled"

    # No proof at all is refused before anything is read.
    bare = client.get(f"{host.base}/sessions/s1")
    assert bare.status_code == 401

    # A removed computer is refused.
    actor["id"] = owner
    assert client.delete(f"/api/v1/hosts/devices/{device}").status_code == 200
    actor["id"] = None
    revoked = host.call("GET", "/sessions/s1")
    assert (revoked.status_code, revoked.json()["detail"]) == (403, {"code": "device_revoked"})


def _records(database, device):
    return database.sql(
        "SELECT (SELECT count(*) FROM public.host_chat_record_sessions WHERE device_id="
        f"'{device}') || '/' || (SELECT count(*) FROM public.host_chat_record_events "
        f"WHERE device_id='{device}');")


def test_only_the_owner_has_a_computers_records_and_revocation_retains_them(api, database):
    """ADR-025 decision D: a cloud computer's records are its owner's alone (no
    teammate or other account reads them, and no person reads them past the
    computer); revoking access retains the records."""
    client, actor = api
    owner, teammate = str(uuid4()), str(uuid4())
    users(database, owner, teammate)
    device, key = _register(client, actor, owner, name="Cloud A")
    kept_device, kept_key = _register(client, actor, owner, name="Cloud B")
    host = Computer(client, owner, device, key)
    kept = Computer(client, owner, kept_device, kept_key)
    for computer, session in ((host, "s1"), (kept, "s2")):
        assert computer.call("PUT", f"/sessions/{session}", _session(session)).status_code == 200
        appended = computer.call("POST", f"/sessions/{session}/events", {
            "start_sequence": 1,
            "events": [_event("turn.started", T1, turn="t1"),
                       _event("turn.completed", T2, turn="t1")]})
        assert appended.status_code == 200, appended.text
    assert _records(database, device) == "1/2"

    # A person signed in (the owner included) never reads them past the computer.
    for person in (teammate, owner):
        actor["id"] = person
        assert client.get(f"{host.base}/sessions/s1").status_code == 401
        assert client.get(f"{host.base}/sessions").status_code == 401
    # Nor can another account remove the computer, or its records with it.
    actor["id"] = teammate
    client.delete(f"/api/v1/hosts/devices/{device}")
    actor["id"] = None
    assert host.call("GET", "/sessions/s1").status_code == 200
    assert _records(database, device) == "1/2"

    # Revoking access immediately denies reads and retains sessions and events.
    actor["id"] = owner
    assert client.delete(f"/api/v1/hosts/devices/{device}").json() == {"revoked": True}
    actor["id"] = None
    assert host.call("GET", "/sessions/s1").status_code == 403
    assert _records(database, device) == "1/2"
    # The owner's other computer keeps its own.
    assert _records(database, kept_device) == "1/2"
    assert kept.call("GET", "/sessions/s2").status_code == 200


def test_the_signed_target_covers_method_path_query_and_body():
    body = b'{"start_sequence":1}'
    target = records_target("POST", "/api/v1/hosts/devices/d/chat-records/sessions/s1/events", body)
    assert target == ("POST /api/v1/hosts/devices/d/chat-records/sessions/s1/events sha256:"
                      + hashlib.sha256(body).hexdigest())
    assert records_target("GET", "/x?limit=1", b"").endswith(hashlib.sha256(b"").hexdigest())


def test_a_built_in_agent_turn_from_a_host_lands_in_both_tables(api, database):
    """The requests a headless Host sent for one `puppyone-agent` turn, replayed
    as that Host's device: every one is accepted, the session row and all its
    events are in the two tables, the reply among them."""
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)
    wire = json.loads(HOST_TURN_WIRE.read_text())
    session_id = wire[0]["body"]["id"]
    for request in wire:
        answered = host.call(request["method"], request["route"], request["body"])
        assert answered.status_code == 200, (request["method"], request["route"], answered.text)

    sent = [event for request in wire for event in (request["body"] or {}).get("events", [])]
    final = wire[-1]["body"]["session_patch"]
    row = json.loads(database.sql(
        "SELECT row_to_json(s) FROM public.host_chat_record_sessions s "
        f"WHERE device_id='{device}' AND id='{session_id}';"))
    assert row["provider_id"] == "puppyone-agent"
    assert row["workspace_root"] == "/workspace"
    assert row["last_sequence"] == len(sent)
    assert (row["last_state"], row["title"], row["model"]) == (
        final["last_state"], final["title"], final["model"])
    stored = database.sql(
        "SELECT string_agg(kind, ',' ORDER BY sequence) FROM public.host_chat_record_events "
        f"WHERE device_id='{device}' AND session_id='{session_id}';")
    assert stored.split(",") == [event["kind"] for event in sent]
    assert "turn.completed" in stored
    reply = database.sql(
        "SELECT count(*) FROM public.host_chat_record_events "
        f"WHERE device_id='{device}' AND session_id='{session_id}' "
        "AND envelope::text LIKE '%Hello from the cloud computer.%';")
    assert int(reply) >= 1

    # Read back through the API, as the Host does after a restart.
    loaded = host.call("GET", f"/sessions/{session_id}/events").json()
    assert [event["kind"] for event in loaded["events"]] == [event["kind"] for event in sent]


def test_owner_reads_chat_history_incrementally_and_revocation_blocks_access(api, database):
    """Step 17g: human owner reads host_chat_record_* via /chat-history/* without waking Host."""
    client, actor = api
    owner, teammate = str(uuid4()), str(uuid4())
    users(database, owner, teammate)
    device, key = _register(client, actor, owner)
    host = Computer(client, owner, device, key)

    assert host.call("PUT", "/sessions/s1", _session("s1", title="Sleep safe", provider="puppyone-agent")).status_code == 200
    assert host.call("POST", "/sessions/s1/events", {
        "start_sequence": 1,
        "events": [_event("turn.started", T1, turn="t1"), _event("assistant.delta", T2, turn="t1", item="i1", text="Hi ")],
    }).status_code == 200

    # Owner reads sessions & events with human auth (no device signature).
    actor["id"] = owner
    listed = client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions")
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()["sessions"]] == ["s1"]

    ev0 = client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions/s1/events", params={"after": 0})
    assert ev0.status_code == 200, ev0.text
    assert [e["sequence"] for e in ev0.json()["events"]] == [1, 2]
    assert ev0.json()["last_sequence"] == 2

    # Host appends more events while running; owner resumes from after=2 without drops or duplicates.
    actor["id"] = None
    assert host.call("POST", "/sessions/s1/events", {
        "start_sequence": 3,
        "events": [
            _event("assistant.completed", T3, turn="t1", item="i1", text="Hi there"),
            _event("turn.completed", T4, turn="t1"),
        ],
    }).status_code == 200

    actor["id"] = owner
    ev_tail = client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions/s1/events", params={"after": 2})
    assert ev_tail.status_code == 200, ev_tail.text
    assert [e["sequence"] for e in ev_tail.json()["events"]] == [3, 4]
    assert ev_tail.json()["last_sequence"] == 4

    # Non-owner gets 403 on both list and events.
    actor["id"] = teammate
    r_list = client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions")
    r_events = client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions/s1/events")
    assert r_list.status_code == 403
    assert r_events.status_code == 403
    assert r_list.json()["detail"] == r_events.json()["detail"] == {"code": "host_access_denied"}

    # Revoking the device immediately blocks owner reads too.
    actor["id"] = owner
    assert client.delete(f"/api/v1/hosts/devices/{device}").json() == {"revoked": True}
    assert client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions").status_code == 403
    assert client.get(f"/api/v1/hosts/devices/{device}/chat-history/sessions/s1/events").status_code == 403


