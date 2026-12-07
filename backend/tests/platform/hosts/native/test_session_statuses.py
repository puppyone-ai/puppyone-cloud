"""Native PostgreSQL 17 + PostgREST tests for cross-machine session statuses,
monotonic (generation, revision), independent window leases, caller device auth,
and instant revocation of B's outbound tunnels & SSE streams.
"""

import base64
from contextlib import ExitStack
from uuid import uuid4

import asyncssh
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from starlette.websockets import WebSocketDisconnect

import src.platform.auth.dependencies as auth_dependencies
import src.platform.hosts.router as hosts_router
from src.platform.auth.models import CurrentUser
from src.platform.hosts.ssh_authority import HostSshAuthority
from tests.platform.hosts.native.support import _exit, caller_headers, connect, users

T1 = "2026-12-08T01:00:00Z"
T2 = "2026-12-08T01:01:00Z"
T3 = "2026-12-08T01:02:00Z"


def _register_device(client, actor, owner, name="Mac"):
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(
        key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode()
    device = client.post(
        "/api/v1/hosts/devices",
        json={"public_key": public, "name": name, "platform": "darwin"},
    ).json()["device_id"]
    return device, key


def _register_device_and_agent_folder(client, actor, owner):
    device, key = _register_device(client, actor, owner, name="Mac A")
    folder = str(uuid4())
    assert client.post(
        f"/api/v1/hosts/devices/{device}/folders",
        json={"folder_id": folder, "name": "work", "writable": True},
    ).status_code == 201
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
    assert columns == "device_id,folder_id,generation,occurred_at,owner_user_id,revision,session_id,state,updated_at"
    for forbidden in ("title", "path", "prompt", "content", "message"):
        assert forbidden not in columns
    for tbl in ("host_session_statuses", "host_window_leases"):
        assert database.sql(
            f"SELECT has_table_privilege('service_role','public.{tbl}','SELECT');"
        ) == "f", tbl


def test_generation_revision_window_lease_anti_spoofing_and_snapshot_rules(database, api):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    device_a, agent_folder, key_a = _register_device_and_agent_folder(client, actor, owner)
    device_b, key_b = _register_device(client, actor, owner, name="Mac B")
    stranger_dev, stranger_key = _register_device(client, actor, stranger, name="Stranger")

    # A folder without folder.agent cannot report session statuses (P6 defense-in-depth).
    actor["id"] = owner
    plain_folder = str(uuid4())
    assert client.post(
        f"/api/v1/hosts/devices/{device_a}/folders",
        json={"folder_id": plain_folder, "name": "docs", "writable": True},
    ).status_code == 201
    denied_plain = client.post(
        f"/api/v1/hosts/devices/{device_a}/sessions/status",
        headers=caller_headers(owner, device_a, key_a, "session-status", device_a),
        json={
            "folder_id": plain_folder,
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "running",
            "generation": 1,
            "revision": 1,
            "occurred_at": T1,
        },
    )
    assert denied_plain.status_code == 403

    # Device B (same owner!) CANNOT spoof Device A's statuses or window heartbeats.
    spoof = client.post(
        f"/api/v1/hosts/devices/{device_a}/sessions/status",
        headers=caller_headers(owner, device_b, key_b, "session-status", device_a),
        json={
            "folder_id": agent_folder,
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "running",
            "generation": 1,
            "revision": 1,
            "occurred_at": T1,
        },
    )
    assert spoof.status_code == 403 and spoof.json()["detail"] == {"code": "device_mismatch"}

    # Stranger cannot report or read owner's statuses.
    actor["id"] = stranger
    assert client.post(
        f"/api/v1/hosts/devices/{device_a}/sessions/status",
        headers=caller_headers(stranger, stranger_dev, stranger_key, "session-status", device_a),
        json={
            "folder_id": agent_folder,
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "running",
            "generation": 1,
            "revision": 1,
            "occurred_at": T1,
        },
    ).status_code == 403
    assert client.get(
        "/api/v1/hosts/statuses",
        headers=caller_headers(stranger, stranger_dev, stranger_key, "statuses", "*"),
    ).json()["devices"][0]["sessions"] == []

    actor["id"] = owner
    with ExitStack() as sockets:
        connect(client, sockets, owner, device_a, key_a)

        # Report s1 at (generation=1, revision=120).
        r1 = client.post(
            f"/api/v1/hosts/devices/{device_a}/sessions/status",
            headers=caller_headers(owner, device_a, key_a, "session-status", device_a),
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "running",
                "generation": 1,
                "revision": 120,
                "occurred_at": T1,
            },
        )
        assert r1.status_code == 200 and r1.json()["applied"] is True

        # Same generation, older/equal revision -> ignored.
        r_old = client.post(
            f"/api/v1/hosts/devices/{device_a}/sessions/status",
            headers=caller_headers(owner, device_a, key_a, "session-status", device_a),
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "finished",
                "generation": 1,
                "revision": 120,
                "occurred_at": T2,
            },
        )
        assert r_old.status_code == 200 and r_old.json()["applied"] is False

        # Machine A restarts PuppyOne -> generation bumps 1 -> 2, revision resets to 3 (< 120)!
        # Lexicographic (2, 3) > (1, 120) MUST overwrite cleanly!
        r_restart = client.post(
            f"/api/v1/hosts/devices/{device_a}/sessions/status",
            headers=caller_headers(owner, device_a, key_a, "session-status", device_a),
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "needs_approval",
                "generation": 2,
                "revision": 3,
                "occurred_at": T2,
            },
        )
        assert r_restart.status_code == 200 and r_restart.json()["applied"] is True

        # Out-of-order delayed packet from old generation (1, 999) MUST be ignored!
        r_delayed = client.post(
            f"/api/v1/hosts/devices/{device_a}/sessions/status",
            headers=caller_headers(owner, device_a, key_a, "session-status", device_a),
            json={
                "folder_id": agent_folder,
                "session_id": "11111111-1111-4111-8111-111111111111",
                "state": "running",
                "generation": 1,
                "revision": 999,
                "occurred_at": T3,
            },
        )
        assert r_delayed.status_code == 200 and r_delayed.json()["applied"] is False

        # B reads statuses: A is online AND window_online -> sees exact state 'needs_approval'.
        def dev_a_view():
            devices = client.get(
                "/api/v1/hosts/statuses",
                headers=caller_headers(owner, device_b, key_b, "statuses", "*"),
            ).json()["devices"]
            return next(d for d in devices if d["id"] == device_a)

        live = dev_a_view()
        assert live["online"] is True and live["window_online"] is True
        assert live["sessions"][0]["state"] == "needs_approval"
        assert (live["sessions"][0]["generation"], live["sessions"][0]["revision"]) == (2, 3)

        # Window exits (Cmd+Q) while Host stays online -> state projects 'app_not_running', row preserved!
        assert client.delete(
            f"/api/v1/hosts/devices/{device_a}/window/heartbeat",
            headers=caller_headers(owner, device_a, key_a, "window-offline", device_a),
        ).status_code == 200
        win_off = dev_a_view()
        assert win_off["online"] is True and win_off["window_online"] is False
        assert win_off["sessions"][0]["state"] == "app_not_running"
        assert database.sql(
            f"SELECT count(*) FROM public.host_session_statuses WHERE device_id='{device_a}';"
        ) == "1"

        # Window starts again (heartbeat) -> stored state immediately restored!
        assert client.put(
            f"/api/v1/hosts/devices/{device_a}/window/heartbeat",
            headers=caller_headers(owner, device_a, key_a, "window-heartbeat", device_a),
            json={"lease_seconds": 30},
        ).status_code == 200
        assert dev_a_view()["sessions"][0]["state"] == "needs_approval"

        # Window lease expires silently (>30s crash) while Host stays online -> 'app_not_running'!
        database.sql(
            f"UPDATE public.host_window_leases SET lease_until = clock_timestamp() - interval '5 seconds' "
            f"WHERE device_id = '{device_a}';"
        )
        assert dev_a_view()["sessions"][0]["state"] == "app_not_running"

        # Host ALSO goes offline -> 'unknown', row STILL preserved!
        database.sql(
            f"UPDATE public.host_connections SET lease_until = clock_timestamp() - interval '5 seconds' "
            f"WHERE device_id = '{device_a}';"
        )
        host_off = dev_a_view()
        assert host_off["online"] is False and host_off["sessions"][0]["state"] == "unknown"
        assert database.sql(
            f"SELECT count(*) FROM public.host_session_statuses WHERE device_id='{device_a}';"
        ) == "1"

        # Restore both leases and test incomplete vs complete snapshot.
        database.sql(
            f"UPDATE public.host_connections SET lease_until = clock_timestamp() + interval '30 seconds' "
            f"WHERE device_id = '{device_a}'; "
            f"UPDATE public.host_window_leases SET lease_until = clock_timestamp() + interval '30 seconds' "
            f"WHERE device_id = '{device_a}';"
        )
        assert client.put(
            f"/api/v1/hosts/devices/{device_a}/sessions/snapshot",
            headers=caller_headers(owner, device_a, key_a, "session-snapshot", device_a),
            json={"complete": False, "sessions": []},
        ).json()["removed"] == []
        assert len(dev_a_view()["sessions"]) == 1

        comp = client.put(
            f"/api/v1/hosts/devices/{device_a}/sessions/snapshot",
            headers=caller_headers(owner, device_a, key_a, "session-snapshot", device_a),
            json={"complete": True, "sessions": []},
        )
        assert comp.status_code == 200 and len(comp.json()["removed"]) == 1
        assert dev_a_view()["sessions"] == []


def test_revoking_b_immediately_disconnects_b_outbound_tunnel_to_a_and_blocks_new_access(database, api, monkeypatch):
    """Acceptance #8: revoking B on A immediately disconnects B's active tunnel to A,
    blocks B from issuing new SSH certificates, opening new tunnels, or reading statuses,
    while leaving A's own host socket alive.
    """
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    authority = HostSshAuthority()
    monkeypatch.setattr(hosts_router, "host_ssh_authority", lambda: authority)

    class Auth:
        def get_current_user(self, token):
            if token != "owner-token":
                raise ValueError("bad token")
            return CurrentUser(user_id=owner, role="authenticated")

    monkeypatch.setattr(auth_dependencies, "get_auth_service", lambda: Auth())
    device_a, folder_a, key_a = _register_device_and_agent_folder(client, actor, owner)
    device_b, key_b = _register_device(client, actor, owner, name="Mac B")

    with ExitStack() as sockets:
        host_a = connect(client, sockets, owner, device_a, key_a)

        # B opens an active tunnel to A's folder.
        tunnel_path = f"/api/v1/hosts/folders/{folder_a}/tunnel"
        tunnel_ctx = client.websocket_connect(
            tunnel_path,
            subprotocols=["version.bearer.owner-token"],
            headers=caller_headers(owner, device_b, key_b, "tunnel", folder_a),
        )
        tunnel_b = tunnel_ctx.__enter__()
        sockets.callback(_exit, tunnel_ctx)
        opened = host_a.receive_json()
        assert opened["type"] == "tunnel_open" and opened["folder_id"] == folder_a
        stream = opened["stream"]
        host_a.send_json({"type": "tunnel_opened", "stream": stream})
        assert tunnel_b.receive_json() == {"type": "ready"}

        # Owner revokes B (from A's settings)!
        revoked = client.delete(f"/api/v1/hosts/devices/{device_b}")
        assert revoked.status_code == 200 and revoked.json() == {"revoked": True}

        # 1. Host A immediately receives tunnel_close for B's stream, and A's own socket stays alive!
        assert host_a.receive_json() == {"type": "tunnel_close", "stream": stream}
        host_a.send_json({"type": "heartbeat"})
        assert host_a.receive_json() == {"type": "heartbeat_ack"}

        # 2. B's active tunnel closes immediately (4004)!
        with pytest.raises(WebSocketDisconnect) as closed:
            tunnel_b.receive_bytes()
        assert closed.value.code == 4004

        # 3. Revoked B can no longer request SSH certs for A, open a tunnel to A, or read statuses!
        user_public = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
        cert_denied = client.post(
            f"/api/v1/hosts/devices/{device_a}/ssh-certificate",
            headers=caller_headers(owner, device_b, key_b, "ssh-certificate", device_a),
            json={"public_key": user_public},
        )
        assert cert_denied.status_code == 403 and cert_denied.json()["detail"] == {"code": "device_revoked"}

        status_denied = client.get(
            "/api/v1/hosts/statuses",
            headers=caller_headers(owner, device_b, key_b, "statuses", "*"),
        )
        assert status_denied.status_code == 403 and status_denied.json()["detail"] == {"code": "device_revoked"}

        with pytest.raises(WebSocketDisconnect) as denied_ws:
            with client.websocket_connect(
                tunnel_path,
                subprotocols=["version.bearer.owner-token"],
                headers=caller_headers(owner, device_b, key_b, "tunnel", folder_a),
            ) as ws2:
                ws2.receive_json()
        assert denied_ws.value.code == 4004
