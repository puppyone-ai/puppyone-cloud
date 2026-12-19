"""Clients can visit a Host without being a Host. Real PostgreSQL, PostgREST and API."""
from uuid import uuid4

import asyncssh
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import src.platform.hosts.router as routes
from src.platform.hosts.ssh_authority import HostSshAuthority
from tests.platform.hosts.native.support import caller_headers, client_registration as registration, users

ROOT = "/api/v1/hosts"


def test_phone_can_get_a_certificate_without_ever_becoming_a_computer(database, api, monkeypatch):
    http, actor = api
    owner, other = str(uuid4()), str(uuid4())
    users(database, owner, other)
    actor.update(id=owner, session=str(uuid4()))
    authority = HostSshAuthority()
    monkeypatch.setattr(routes, "host_ssh_authority", lambda: authority)
    host_key = Ed25519PrivateKey.generate()
    host_body = dict(name="PC", platform="win32", public_key=registration(host_key, owner)["public_key"])
    windows = http.post(ROOT + "/devices", json=host_body).json()["device_id"]
    host_login = actor["session"]
    phone_login = actor["session"] = str(uuid4())
    key = Ed25519PrivateKey.generate()
    body = registration(key, owner)
    url = ROOT + "/clients"
    assert http.post(url, json={**body, "platform": "android"}).status_code == 401
    assert http.post(url, json=registration(host_key, owner)).status_code == 403
    phone = http.post(url, json=body).json()["client_id"]
    assert http.post(url, json=body).json() == {"client_id": phone}
    assert [d["id"] for d in http.get(ROOT).json()["devices"]] == [windows]
    row, = http.get(url).json()["clients"]
    assert set(row) == {"client_id", "platform", "name", "created_at"} and row["platform"] == "ios"
    assert database.sql(f"SELECT count(*) FROM host_devices WHERE id='{phone}'") == "0"
    assert database.sql(f"SELECT count(*) FROM host_device_sessions WHERE session_id='{phone_login}'") == "0"

    def proof(scope, target):
        return caller_headers(owner, "client:" + phone, key, scope, target)

    cert = f"{ROOT}/devices/{windows}/ssh-certificate"
    user_key = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
    request = {"public_key": user_key}
    assert http.post(cert, headers=proof("ssh-certificate", windows), json=request).status_code == 200
    assert http.post(cert, headers=proof("screen", windows), json=request).status_code == 401
    for action in ("pause", "resume", "revoke"):
        assert http.post(f"{ROOT}/devices/{windows}/access/{action}",
                         headers=proof(action + "-access", windows)).status_code == 403
    assert http.get(ROOT + "/statuses", headers=proof("statuses", "*")).status_code == 200
    actor.update(id=other, session=str(uuid4()))
    assert http.get(url).json() == {"clients": []}
    assert http.get(ROOT + "/statuses", headers=proof("statuses", "*")).status_code == 403
    actor.update(id=owner, session=host_login)
    headers = caller_headers(owner, windows, host_key, "revoke-client", phone)
    assert http.delete(f"{url}/{phone}", headers=headers).status_code == 403
    desktop_key = Ed25519PrivateKey.generate()
    desktop = http.post(url, json=registration(desktop_key, owner, "win32")).json()["client_id"]
    proof_headers = caller_headers(owner, "client:" + desktop, desktop_key, "revoke-client", phone)
    assert http.delete(f"{url}/{phone}", headers=proof_headers).json() == {"revoked": True}
    assert [c["client_id"] for c in http.get(url).json()["clients"]] == [desktop]
    assert [d["id"] for d in http.get(ROOT).json()["devices"]] == [windows]
    actor["session"] = phone_login
    assert http.get(ROOT).json()["detail"] == {"code": "session_revoked"}
    assert http.post(url, json=registration(Ed25519PrivateKey.generate(), owner)).status_code == 403
    actor["session"] = str(uuid4())
    assert http.get(ROOT).status_code == 200
    assert http.post(url, json=body).status_code == 403
    assert http.post(cert, headers=proof("ssh-certificate", windows), json=request).status_code == 403


def test_legacy_removal_cannot_be_undone_by_switching_to_client_credentials(database, api):
    http, actor = api
    owner = str(uuid4())
    users(database, owner)
    login = str(uuid4())
    actor.update(id=owner, session=login)
    key = registration(Ed25519PrivateKey.generate(), owner)["public_key"]
    old = http.post(ROOT + "/devices", json=dict(name="Linux", platform="linux", public_key=key)).json()
    actor["session"] = str(uuid4())
    assert http.delete(ROOT + "/devices/" + old["device_id"]).json()["revoked"]
    actor["session"] = login
    body = registration(Ed25519PrivateKey.generate(), owner, "android")
    assert http.post(ROOT + "/clients", json=body).json()["detail"] == {"code": "session_revoked"}
    actor["session"] = None
    assert http.post(ROOT + "/clients", json=body).status_code == 401
    assert database.sql("SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema='public' "
                        "AND table_name IN ('host_clients','host_client_sessions') AND grantee IN "
                        "('anon','authenticated','service_role')") == "0"
