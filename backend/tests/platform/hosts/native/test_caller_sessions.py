"""Removing a computer retires the sign-in session it used (real PostgreSQL 17 + PostgREST).

A removed computer keeps its account sign-in. Its app could otherwise make a
fresh key and register itself again as a "new" computer, undoing the removal.
"""

import base64
from uuid import uuid4

import asyncssh
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import src.platform.hosts.router as hosts_router
from src.platform.hosts.ssh_authority import HostSshAuthority
from tests.platform.hosts.native.support import caller_headers, users


def _key():
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(
        key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode()
    return key, public


def _register(client, name):
    key, public = _key()
    response = client.post("/api/v1/hosts/devices", json={"public_key": public, "name": name, "platform": "darwin"})
    return response, key


def _certificate(client, owner, caller, key, target):
    user_public = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
    return client.post(f"/api/v1/hosts/devices/{target}/ssh-certificate",
                       headers=caller_headers(owner, caller, key, "ssh-certificate", target),
                       json={"public_key": user_public})


def test_removed_computer_cannot_register_itself_back_until_it_signs_in_again(database, api, monkeypatch):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    authority = HostSshAuthority()
    monkeypatch.setattr(hosts_router, "host_ssh_authority", lambda: authority)
    session_a, session_b, session_b_again = str(uuid4()), str(uuid4()), str(uuid4())
    actor["id"] = owner

    actor["session"] = session_a
    registered_a, key_a = _register(client, "Mac A")
    assert registered_a.status_code == 201, registered_a.text
    device_a = registered_a.json()["device_id"]

    actor["session"] = session_b
    registered_b, key_b = _register(client, "Mac B")
    assert registered_b.status_code == 201, registered_b.text
    device_b = registered_b.json()["device_id"]
    assert _certificate(client, owner, device_b, key_b, device_a).status_code == 200

    # A removes B.
    actor["session"] = session_a
    assert client.delete(f"/api/v1/hosts/devices/{device_b}").json() == {"revoked": True}

    # B's app makes a fresh key and tries to come back as a "new" computer: refused.
    actor["session"] = session_b
    again, _ = _register(client, "Mac B")
    assert again.status_code == 403 and again.json()["detail"] == {"code": "session_revoked"}
    # Its old identity is refused too, and it cannot manage the remaining computers.
    denied = _certificate(client, owner, device_b, key_b, device_a)
    assert denied.status_code == 403 and denied.json()["detail"] == {"code": "session_revoked"}
    assert client.get("/api/v1/hosts").json()["detail"] == {"code": "session_revoked"}
    removal = client.delete(f"/api/v1/hosts/devices/{device_a}")
    assert removal.status_code == 403 and removal.json()["detail"] == {"code": "session_revoked"}
    assert client.get(
        "/api/v1/hosts/statuses", headers=caller_headers(owner, device_b, key_b, "statuses", "*")
    ).json()["detail"] == {"code": "session_revoked"}

    # Even A's own valid proof is refused when sent under B's retired sign-in session.
    borrowed = _certificate(client, owner, device_a, key_a, device_a)
    assert borrowed.status_code == 403 and borrowed.json()["detail"] == {"code": "session_revoked"}

    # A is untouched.
    actor["session"] = session_a
    assert client.get("/api/v1/hosts").status_code == 200
    assert _certificate(client, owner, device_a, key_a, device_a).status_code == 200

    # B signs in again (a new session): it may register as a new computer and connect.
    actor["session"] = session_b_again
    back, key_back = _register(client, "Mac B")
    assert back.status_code == 201, back.text
    device_back = back.json()["device_id"]
    assert device_back != device_b
    assert _certificate(client, owner, device_back, key_back, device_a).status_code == 200


def test_sessions_are_bound_only_after_a_valid_proof_and_tokens_without_a_session_still_work(database, api):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    actor["id"] = owner

    actor["session"] = None
    registered_a, _ = _register(client, "Mac A")
    device_a = registered_a.json()["device_id"]
    assert registered_a.status_code == 201

    # A forged proof for A under session X does not bind X to A ...
    forger = str(uuid4())
    actor["session"] = forger
    bad = client.get("/api/v1/hosts/statuses",
                     headers=caller_headers(owner, device_a, Ed25519PrivateKey.generate(), "statuses", "*"))
    assert bad.status_code == 401
    # ... so removing A later does not retire X.
    actor["session"] = None
    assert client.delete(f"/api/v1/hosts/devices/{device_a}").json() == {"revoked": True}
    actor["session"] = forger
    fresh, _ = _register(client, "Mac X")
    assert fresh.status_code == 201, fresh.text
    assert database.sql(
        f"SELECT count(*) FROM public.host_device_sessions WHERE session_id = '{forger}' "
        f"AND device_id = '{device_a}'") == "0"


def test_session_table_and_functions_are_service_only(database):
    assert database.sql(
        "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.host_device_sessions'::regclass") == "t"
    assert database.sql(
        "SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema = 'public' "
        "AND table_name = 'host_device_sessions' AND grantee IN ('anon', 'authenticated', 'service_role')") == "0"
    for signature in ("host_session_admit(uuid,uuid)", "host_caller_key(uuid,uuid,uuid)",
                      "host_device_revoke_access(uuid,uuid,uuid,uuid)", "host_device_set_paused(uuid,uuid,boolean)",
                      "host_caller_bind(uuid,uuid,uuid)",
                      "host_device_register_session(uuid,bytea,text,text,uuid)"):
        assert database.sql(
            f"SELECT has_function_privilege('anon', 'public.{signature}', 'EXECUTE')::text || ',' || "
            f"has_function_privilege('authenticated', 'public.{signature}', 'EXECUTE')::text || ',' || "
            f"has_function_privilege('service_role', 'public.{signature}', 'EXECUTE')::text") == "false,false,true"
    assert database.sql(
        "SELECT has_function_privilege('service_role', 'public.host_session_retired(uuid,uuid)', 'EXECUTE')"
    ) == "f"


def test_personal_device_access_is_directional_and_recoverable(database, api):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    actor["id"] = owner
    devices = []
    for platform in ("darwin", "win32", "linux"):
        actor["session"] = str(uuid4())
        key, public = _key()
        response = client.post("/api/v1/hosts/devices", json={
            "public_key": public, "name": platform, "platform": platform})
        assert response.status_code == 201, response.text
        devices.append((actor["session"], response.json()["device_id"], key))
    mac, windows, linux = devices

    def change(source, target, action, proof=None):
        actor["session"] = source[0]
        return client.post(f"/api/v1/hosts/devices/{target[1]}/access/{action}", headers=caller_headers(
            owner, source[1], source[2], f"{proof or action}-access", target[1]))

    def catalog(source):
        actor["session"] = source[0]
        response = client.get("/api/v1/hosts")
        return {row["id"]: row["state"] for row in response.json()["devices"]}

    assert change(mac, windows, "pause").status_code == 403
    assert change(windows, windows, "pause").json() == {"paused": True}
    assert catalog(mac) == catalog(windows) == catalog(linux)
    assert catalog(mac)[windows[1]] == "paused"
    assert change(windows, windows, "resume", proof="pause").status_code == 401
    assert change(windows, windows, "resume").json() == {"paused": False}
    assert catalog(linux)[windows[1]] == "active"
    assert change(mac, mac, "revoke").status_code == 403
    assert change(mac, windows, "revoke").json() == {"revoked": True}
    assert change(mac, windows, "revoke").json() == {"revoked": False}
    assert catalog(mac) == catalog(linux) == {mac[1]: "active", linux[1]: "active"}
    assert change(windows, linux, "revoke").status_code == 403
    assert client.get("/api/v1/hosts").status_code == 403
    assert _register(client, "revoked")[0].status_code == 403
    actor["session"] = str(uuid4())
    fresh, _ = _register(client, "returned")
    assert fresh.status_code == 201
    assert fresh.json()["device_id"] in catalog(mac)
    assert windows[1] not in catalog(linux)


def test_stable_identity_survives_rejoin_without_reusing_authority(database, api):
    import time

    client, actor = api
    owner, device, first_login = str(uuid4()), str(uuid4()), str(uuid4())
    users(database, owner)
    actor.update(id=owner, session=first_login)
    initial, initial_public = _key()
    continuity = _key()
    # Upgrade an already populated legacy registration in place.
    url = "/api/v1/hosts/devices"
    legacy = client.post(url, json={"name": "STEVE", "platform": "darwin", "public_key": initial_public})
    registration = legacy.json()["device_id"]

    def body(grant, identity=continuity, stable=device, platform="darwin", account=owner):
        key, public = grant
        proof, pub = identity
        now = int(time.time())
        message = (f"puppyone-device-id-v1\n{account}\n{stable}\n{public}\n{pub}\n"
                   f"{platform}\n{now}\nSTEVE").encode()
        return {"public_key": public, "name": "STEVE", "platform": platform, "identity": {
            "device_id": stable, "identity_key": pub, "timestamp": now,
            "signature": base64.b64encode(key.sign(message)).decode(),
            "identity_signature": base64.b64encode(proof.sign(message)).decode()}}

    first = body((initial, initial_public))
    for _ in range(2):
        assert client.post(url, json=first).json() == {"device_id": device, "registration_id": registration}
    row, = client.get("/api/v1/hosts").json()["devices"]
    assert row["id"] == row["registration_id"] == registration and row["device_id"] == device
    assert "identity_public_key" not in row
    invalid = body((initial, initial_public))
    invalid["identity"]["identity_signature"] = invalid["identity"]["signature"]
    assert client.post(url, json=invalid).status_code == 403
    invalid["identity"]["timestamp"] = 1
    assert client.post(url, json=invalid).status_code == 401
    changed = body(_key())
    changed["identity"]["device_id"] = str(uuid4())
    assert client.post(url, json=changed).status_code == 403
    assert client.post(url, json=body(_key())).status_code == 409
    assert client.post(url, json=body((initial, initial_public), stable=str(uuid4()))).status_code == 409
    assert database.sql(f"SELECT count(*) FROM host_devices WHERE owner_user_id='{owner}'") == "1"

    actor["session"] = str(uuid4())
    assert client.delete(f"{url}/{registration}").json()["revoked"]
    actor["session"] = first_login
    renewed = body(_key(), platform="linux")
    assert client.post(url, json=renewed).status_code == 403
    actor["session"] = str(uuid4())
    assert client.post(url, json=body(_key(), _key())).status_code == 409
    returned = client.post(url, json=renewed)
    assert returned.status_code == 201, returned.text
    assert returned.json()["device_id"] == device
    assert returned.json()["registration_id"] != registration
    row, = client.get("/api/v1/hosts").json()["devices"]
    assert row["device_id"] == device and row["folders"] == []
    assert row["registration_id"] == returned.json()["registration_id"]
    # Credentials and project grants do not cross between accounts on one Host.
    second = str(uuid4())
    users(database, second)
    actor.update(id=second, session=str(uuid4()))
    other = client.post(url, json=body(_key(), _key(), account=second))
    assert other.status_code == 201, other.text
    assert other.json()["device_id"] == device
    assert other.json()["registration_id"] != returned.json()["registration_id"]
    assert database.sql(f"SELECT state FROM host_devices WHERE id='{registration}'") == "revoked"
    assert database.sql("SELECT has_function_privilege('authenticated', "
                        "'public.host_device_register_identity(uuid,bytea,text,text,uuid,uuid,bytea)', 'EXECUTE')") == "f"
