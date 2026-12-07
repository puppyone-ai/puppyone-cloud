"""Native PostgreSQL 17 + PostgREST tests for cross-machine session statuses (P3)."""

import base64
from contextlib import ExitStack
from uuid import uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from tests.platform.hosts.native.support import connect, users

T1 = "2026-12-08T01:00:00Z"
T2 = "2026-12-08T01:01:00Z"
T3 = "2026-12-08T01:02:00Z"


def _register_device_and_agent_folder(client, actor, owner):
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(
        key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode()
    device = client.post(
        "/api/v1/hosts/devices",
        json={"public_key": public, "name": "Mac A", "platform": "darwin"},
    ).json()["device_id"]
    folder = str(uuid4())
    assert client.post(
        f"/api/v1/hosts/devices/{device}/folders",
        json={"folder_id": folder, "name": "work", "writable": True},
    ).status_code == 201
    # Enable folder.agent explicitly.
    patch = client.patch(
        f"/api/v1/hosts/devices/{device}/folders/{folder}",
        json={"name": "work", "writable": True, "expected_revision": 1, "agent": True},
    )
    assert patch.status_code == 200, patch.text
    return device, folder, key


def test_status_table_has_no_sensitive_columns_and_no_direct_table_grants(database, repository):
    columns = database.sql(
        "SELECT string_agg(column_name, ',' ORDER BY column_name) "
        "FROM information_schema.columns "
        "WHERE table_schema='public' AND table_name='host_session_statuses';"
    )
    assert columns == "device_id,folder_id,occurred_at,owner_user_id,revision,session_id,state,updated_at"
    for forbidden in ("title", "path", "prompt", "content", "message"):
        assert forbidden not in columns
    assert database.sql(
        "SELECT has_table_privilege('service_role','public.host_session_statuses','SELECT');"
    ) == "f"


def test_auth_isolation_revision_monotonicity_offline_unknown_and_snapshot_rules(database, api):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    device, agent_folder, key = _register_device_and_agent_folder(client, actor, owner)

    # A folder without folder.agent cannot report session statuses (P6 defense-in-depth).
    plain_folder = str(uuid4())
    assert client.post(
        f"/api/v1/hosts/devices/{device}/folders",
        json={"folder_id": plain_folder, "name": "docs", "writable": True},
    ).status_code == 201
    denied_plain = client.post(
        f"/api/v1/hosts/devices/{device}/sessions/status",
        json={
            "folder_id": plain_folder,
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "running",
            "revision": 1,
            "occurred_at": T1,
        },
    )
    assert denied_plain.status_code == 403

    # Stranger cannot report status, report snapshot, or read owner's statuses.
    actor["id"] = stranger
    assert client.post(
        f"/api/v1/hosts/devices/{device}/sessions/status",
        json={
            "folder_id": agent_folder,
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "running",
            "revision": 1,
            "occurred_at": T1,
        },
    ).status_code == 403
    assert client.put(
        f"/api/v1/hosts/devices/{device}/sessions/snapshot",
        json={"complete": True, "sessions": []},
    ).status_code == 403
    assert client.get("/api/v1/hosts/statuses").json() == {"devices": []}

    # Owner brings device online via real device WebSocket connection.
    actor["id"] = owner
    with ExitStack() as sockets:
        connect(client, sockets, owner, device, key)

        # Report s1 at revision 5.
        r1 = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "running",
                "revision": 5,
                "occurred_at": T1,
            },
        )
        assert r1.status_code == 200 and r1.json()["applied"] is True

        # Older (rev 4) and equal (rev 5) revisions are ignored.
        r_old = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "finished",
                "revision": 4,
                "occurred_at": T2,
            },
        )
        assert r_old.status_code == 200 and r_old.json()["applied"] is False
        r_eq = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "needs_approval",
                "revision": 5,
                "occurred_at": T2,
            },
        )
        assert r_eq.status_code == 200 and r_eq.json()["applied"] is False

        # Higher revision (rev 6) overwrites.
        r_hi = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "needs_approval",
                "revision": 6,
                "occurred_at": T2,
            },
        )
        assert r_hi.status_code == 200 and r_hi.json()["applied"] is True

        # Add a second session s2 at rev 3.
        assert client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "22222222-2222-4222-8222-222222222222",
                "state": "needs_answer",
                "revision": 3,
                "occurred_at": T2,
            },
        ).json()["applied"] is True

        # While device is online, both sessions show their exact reported states.
        [dev] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert dev["online"] is True
        by_id = {s["session_id"]: s for s in dev["sessions"]}
        assert by_id["11111111-1111-4111-8111-111111111111"]["state"] == "needs_approval"
        assert by_id["11111111-1111-4111-8111-111111111111"]["revision"] == 6
        assert by_id["22222222-2222-4222-8222-222222222222"]["state"] == "needs_answer"

        # Expire the device's lease -> GET /statuses returns online=False and state='unknown',
        # WITHOUT deleting rows from host_session_statuses!
        database.sql(
            f"UPDATE public.host_connections SET lease_until = clock_timestamp() - interval '5 seconds' "
            f"WHERE device_id = '{device}';"
        )
        [offline_dev] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert offline_dev["online"] is False
        assert {s["session_id"]: s["state"] for s in offline_dev["sessions"]} == {
            "11111111-1111-4111-8111-111111111111": "unknown",
            "22222222-2222-4222-8222-222222222222": "unknown",
        }
        assert database.sql(
            f"SELECT count(*) FROM public.host_session_statuses WHERE device_id='{device}';"
        ) == "2"

        # Restore lease -> stored states immediately visible again!
        database.sql(
            f"UPDATE public.host_connections SET lease_until = clock_timestamp() + interval '30 seconds' "
            f"WHERE device_id = '{device}';"
        )
        [back_online] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert back_online["online"] is True
        assert {s["session_id"]: s["state"] for s in back_online["sessions"]} == {
            "11111111-1111-4111-8111-111111111111": "needs_approval",
            "22222222-2222-4222-8222-222222222222": "needs_answer",
        }

        # Incomplete snapshot (`complete: false`) updates newer revisions and NEVER deletes missing sessions.
        inc = client.put(
            f"/api/v1/hosts/devices/{device}/sessions/snapshot",
            json={
                "complete": False,
                "sessions": [
                    {
                        "folder_id": agent_folder,
                        "session_id": "11111111-1111-4111-8111-111111111111",
                        "state": "finished",
                        "revision": 7,
                        "occurred_at": T3,
                    }
                ],
            },
        )
        assert inc.status_code == 200
        assert inc.json()["removed"] == []
        assert len(inc.json()["applied"]) == 1
        [after_inc] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert {s["session_id"]: (s["state"], s["revision"]) for s in after_inc["sessions"]} == {
            "11111111-1111-4111-8111-111111111111": ("finished", 7),
            "22222222-2222-4222-8222-222222222222": ("needs_answer", 3),
        }

        # Complete snapshot (`complete: true`) removes absent sessions (s2) and ignores stale rev for s1.
        comp = client.put(
            f"/api/v1/hosts/devices/{device}/sessions/snapshot",
            json={
                "complete": True,
                "sessions": [
                    {
                        "folder_id": agent_folder,
                        "session_id": "11111111-1111-4111-8111-111111111111",
                        "state": "running",
                        "revision": 2,  # stale -> ignored
                        "occurred_at": T1,
                    }
                ],
            },
        )
        assert comp.status_code == 200
        assert comp.json()["applied"] == []
        assert [r["session_id"] for r in comp.json()["removed"]] == ["22222222-2222-4222-8222-222222222222"]
        [after_comp] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert [(s["session_id"], s["state"], s["revision"]) for s in after_comp["sessions"]] == [
            ("11111111-1111-4111-8111-111111111111", "finished", 7),
        ]

        # Stale `closed` (rev 7 <= 7) does NOT remove s1; newer `closed` (rev 8) removes s1!
        stale_close = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "closed",
                "revision": 7,
                "occurred_at": T3,
            },
        )
        assert stale_close.status_code == 200 and stale_close.json()["applied"] is False
        fresh_close = client.post(
            f"/api/v1/hosts/devices/{device}/sessions/status",
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "closed",
                "revision": 8,
                "occurred_at": T3,
            },
        )
        assert fresh_close.status_code == 200 and fresh_close.json()["removed"] is True
        [after_close] = client.get("/api/v1/hosts/statuses").json()["devices"]
        assert after_close["sessions"] == []
