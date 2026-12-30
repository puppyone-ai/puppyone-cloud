"""Real PostgreSQL 17, real PostgREST and the real HostRepository behind the hosts API.

Supplementary evidence only: one API process and a simulated device in this
process. The Desktop's host and SSH client are accepted across two computers
against the real deployment (Desktop tests/acceptance/two-computers).
"""
import base64
import time
from contextlib import ExitStack
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from starlette.websockets import WebSocketDisconnect

from src.platform.hosts.connection_auth import device_request_message, proof_message
from src.platform.hosts.gateway import CLOSE_REPLACED, CLOSE_REVOKED, CLOSE_UNSUPPORTED
from src.platform.hosts.repository import HOST_COMMANDS
from tests.platform.hosts.native.support import BOOT, _exit, connect, device_challenge, users


def test_real_database_routes_audits_fences_and_revokes(database, api):
    with ExitStack() as sockets:
        _routes_audits_fences_and_revokes(database, *api, sockets)


def _routes_audits_fences_and_revokes(database, client, actor, sockets):
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()

    registered = client.post("/api/v1/hosts/devices", json={"public_key": public, "name": "Mac", "platform": "darwin"})
    assert registered.status_code == 201, registered.text
    device = registered.json()["device_id"]
    # A lost registration reply retries to the same identity.
    assert client.post("/api/v1/hosts/devices", json={"public_key": public, "name": "Mac",
                                                      "platform": "darwin"}).json()["device_id"] == device
    folder, readonly = str(uuid4()), str(uuid4())
    assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                       json={"folder_id": folder, "name": "Notes", "writable": True}).status_code == 201
    assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                       json={"folder_id": readonly, "name": "Reference"}).status_code == 201

    [listed] = client.get("/api/v1/hosts").json()["devices"]
    assert (listed["online"], listed["last_seen_at"], len(listed["folders"])) == (False, None, 2)
    # No plaintext file route exists: a folder's content travels only inside SSH, through a tunnel.
    assert client.get(f"/api/v1/hosts/folders/{folder}/file?path=note.md").status_code == 404

    # A host speaking a protocol this gateway does not serve is told to update,
    # and its one-use challenge is left unconsumed rather than burned.
    outdated, attempt = connect(client, sockets, owner, device, key, protocol=2)
    with pytest.raises(WebSocketDisconnect) as unsupported:
        outdated.receive_json()
    assert unsupported.value.code == CLOSE_UNSUPPORTED
    assert database.sql(f"SELECT used_at IS NULL FROM public.host_connection_challenges "
                        f"WHERE id='{attempt['challenge_id']}';") == "t"
    assert client.get("/api/v1/hosts").json()["devices"][0]["online"] is False

    socket = connect(client, sockets, owner, device, key)
    [listed] = client.get("/api/v1/hosts").json()["devices"]
    assert listed["online"] is True and listed["last_seen_at"]
    assert (listed["protocol"], listed["app_version"]) == (1, "1.4.0")
    assert database.sql(f"SELECT boot_id FROM public.host_connections WHERE device_id='{device}';") == BOOT

    # Another account sees nothing.
    actor["id"] = stranger
    assert client.get("/api/v1/hosts").json()["devices"] == []
    # Claiming someone else's device is a definite denial.
    assert device_challenge(client, stranger, device, key).status_code == 403
    actor["id"] = owner

    socket.send_json({"type": "heartbeat"})
    assert socket.receive_json() == {"type": "heartbeat_ack"}

    # A reconnect replaces the old epoch; the old socket is closed and never served again.
    replacement = connect(client, sockets, owner, device, key)
    with pytest.raises(WebSocketDisconnect) as replaced:
        socket.receive_json()
    assert replaced.value.code == CLOSE_REPLACED
    # Narrowing a folder to read-only applies to the next request; a stale editor is fenced.
    [listed] = client.get("/api/v1/hosts").json()["devices"]
    revision = next(item for item in listed["folders"] if item["id"] == folder)["revision"]
    narrowed = client.patch(f"/api/v1/hosts/devices/{device}/folders/{folder}",
                            json={"name": "Notes", "writable": False, "expected_revision": revision})
    assert narrowed.status_code == 200 and narrowed.json()["revision"] == revision + 1
    assert client.patch(f"/api/v1/hosts/devices/{device}/folders/{folder}",
                        json={"name": "Renamed", "writable": True, "expected_revision": revision}).status_code == 409
    assert client.patch(f"/api/v1/hosts/devices/{device}/folders/{folder}",
        json={"name": "Notes", "writable": True, "expected_revision": revision + 1}).status_code == 200

    audit = database.sql(
        f"SELECT string_agg(operation||':'||outcome, ',' ORDER BY id) FROM public.host_file_events "
        f"WHERE device_id='{device}';")
    # What happens inside a tunnel is never recorded; nothing here even passes through the Cloud.
    assert audit is None or audit == ""
    assert database.sql(
        "SELECT count(*) FROM public.host_file_events WHERE operation IN "
        "('list','read','write','mkdir','move','remove','git');") == "0"
    assert database.sql(
        "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns "
        "WHERE table_schema='public' AND table_name='host_file_events';"
    ) == "id,device_id,folder_id,actor_user_id,operation,outcome,created_at"
    # Issuing each challenge pruned the used ones: the last used challenge and the
    # still-valid one the outdated host never consumed remain, nothing older.
    assert database.sql(
        f"SELECT count(*) FROM public.host_connection_challenges WHERE device_id='{device}';") == "2"

    revoked = client.delete(f"/api/v1/hosts/devices/{device}")
    assert revoked.json() == {"revoked": True}
    with pytest.raises(WebSocketDisconnect) as closed:
        replacement.receive_json()
    assert closed.value.code == CLOSE_REVOKED
    assert device_challenge(client, owner, device, key).status_code == 403
    assert client.get("/api/v1/hosts").json()["devices"] == []


def eventually(check, timeout=10):
    deadline = time.monotonic() + timeout
    while True:
        value = check()
        if value or time.monotonic() > deadline:
            return value
        time.sleep(0.1)


def test_a_host_comes_online_with_its_device_key_and_no_one_signed_in(database, api):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    device = client.post("/api/v1/hosts/devices", json={"public_key": public, "name": "Mac",
                                                       "platform": "darwin"}).json()["device_id"]
    # From here on nobody is signed in: every call below carries only the device key.
    actor["id"] = None

    def ask(signer=key, owner_id=owner, timestamp=None):
        timestamp = int(time.time()) if timestamp is None else timestamp
        signature = base64.b64encode(signer.sign(device_request_message(owner_id, device, timestamp))).decode()
        return client.post(f"/api/v1/hosts/devices/{device}/device-challenge",
                           json={"owner": owner_id, "timestamp": timestamp, "signature": signature})

    issued = ask()
    assert issued.status_code == 200, issued.text
    body = issued.json()
    proof = key.sign(proof_message(owner, device, body["challenge_id"], body["epoch"], body["nonce"]))
    with ExitStack() as sockets:
        session = client.websocket_connect(f"/api/v1/hosts/devices/{device}/connect")
        socket = session.__enter__()
        sockets.callback(_exit, session)
        socket.send_json({"owner": owner, "challenge_id": body["challenge_id"], "epoch": body["epoch"],
                          "nonce": body["nonce"], "signature": base64.b64encode(proof).decode(),
                          "protocol": 1, "boot_id": BOOT, "app_version": "1.4.0"})
        assert socket.receive_json() == {"type": "ready", "epoch": body["epoch"], "device_exec": 1, "apps": 1}
        assert database.sql(f"SELECT epoch FROM public.host_connections WHERE device_id='{device}';") == body["epoch"]

    # Another key, another owner's claim or a stale clock never issue a challenge, and never
    # look like revocation (403), which would make the host forget a key that is still valid.
    before = database.sql(f"SELECT count(*) FROM public.host_connection_challenges WHERE device_id='{device}';")
    forged = ask(signer=Ed25519PrivateKey.generate())
    assert (forged.status_code, forged.json()["detail"]) == (401, {"code": "device_proof_invalid"})
    claimed = ask(owner_id=stranger)
    assert (claimed.status_code, claimed.json()["detail"]) == (403, {"code": "device_revoked"})
    stale = ask(timestamp=int(time.time()) - 3600)
    assert stale.status_code == 401 and stale.json()["detail"]["code"] == "device_clock_skew"
    assert abs(stale.json()["detail"]["server_time"] - time.time()) < 60
    assert database.sql(
        f"SELECT count(*) FROM public.host_connection_challenges WHERE device_id='{device}';") == before

    # Revoked by its owner: a definite denial.
    actor["id"] = owner
    assert client.delete(f"/api/v1/hosts/devices/{device}").status_code == 200
    actor["id"] = None
    revoked = ask()
    assert (revoked.status_code, revoked.json()["detail"]) == (403, {"code": "device_revoked"})


def test_every_host_rpc_is_service_only(database, repository):
    for name in sorted(HOST_COMMANDS):
        privileges = database.sql(
            "SELECT string_agg(r||'='||has_function_privilege(r,p.oid,'EXECUTE'),',' ORDER BY r) "
            "FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace, "
            "unnest(ARRAY['anon','authenticated','service_role']) r "
            f"WHERE n.nspname='public' AND p.proname='{name}';")
        assert privileges == "anon=false,authenticated=false,service_role=true", name
    for table in ("host_devices", "host_retired_keys", "host_folders", "host_connections",
                  "host_connection_challenges", "host_file_events",
                  "host_session_statuses", "host_window_leases"):
        assert database.sql(
            f"SELECT has_table_privilege('service_role','public.{table}','SELECT');") == "f", table


def test_connection_records_are_kept_thirty_days(database, repository):
    owner = str(uuid4())
    users(database, owner)
    device = database.sql(f"SET ROLE service_role; SELECT public.host_device_register('{owner}', "
                          "decode(repeat('cd',32),'hex'), 'Mac', 'darwin');").splitlines()[-1]
    folder = str(uuid4())
    database.sql(f"SET ROLE service_role; SELECT public.host_folder_register('{owner}', '{device}', '{folder}', "
                 "'Notes', ARRAY['folder.read']);")
    database.sql("INSERT INTO public.host_file_events(device_id,folder_id,actor_user_id,operation,outcome,created_at) "
                 f"VALUES ('{device}','{folder}','{owner}','tunnel','succeeded', now() - interval '31 days'),"
                 f"('{device}','{folder}','{owner}','tunnel','succeeded', now() - interval '29 days');")
    repository.command("host_file_event_record", p_actor=owner, p_device=device, p_folder=folder,
                       p_operation="watch", p_outcome="succeeded")
    kept = database.sql("SELECT string_agg(operation || ':' || (created_at > now() - interval '30 days')::text, ',' "
                        f"ORDER BY id) FROM public.host_file_events WHERE device_id='{device}';")
    assert kept == "tunnel:true,watch:true"


def test_stopping_a_share_takes_only_that_folder_off_my_computers(database, api):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    device = client.post("/api/v1/hosts/devices", json={"public_key": public, "name": "Mac",
                                                       "platform": "darwin"}).json()["device_id"]
    notes, reference = str(uuid4()), str(uuid4())
    for folder, name in ((notes, "Notes"), (reference, "Reference")):
        assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                           json={"folder_id": folder, "name": name, "writable": True}).status_code == 201

    def shared():
        return {item["id"] for listed in client.get("/api/v1/hosts").json()["devices"] for item in listed["folders"]}

    [listed] = client.get("/api/v1/hosts").json()["devices"]
    revision = next(item for item in listed["folders"] if item["id"] == notes)["revision"]
    # Someone else cannot stop my share; they learn nothing and change nothing.
    actor["id"] = stranger
    assert client.delete(f"/api/v1/hosts/devices/{device}/folders/{notes}").json() == {"removed": False}
    actor["id"] = owner
    assert shared() == {notes, reference}

    # Stopping takes that folder, and only that folder, off my other computers.
    assert client.delete(f"/api/v1/hosts/devices/{device}/folders/{notes}").json() == {"removed": True}
    assert shared() == {reference}
    # Desktop retries a lost reply: stopping again is answered, not an error.
    again = client.delete(f"/api/v1/hosts/devices/{device}/folders/{notes}")
    assert again.status_code == 200 and again.json() == {"removed": False}
    # A stopped share cannot be revived: not by a stale edit, nor by registering its identity again.
    assert client.patch(f"/api/v1/hosts/devices/{device}/folders/{notes}",
                        json={"name": "Notes", "writable": True, "expected_revision": revision}).status_code == 403
    assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                       json={"folder_id": notes, "name": "Notes", "writable": True}).status_code == 409
    # Sharing the folder again is a new identity, as Desktop's registry makes one.
    again_shared = str(uuid4())
    assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                       json={"folder_id": again_shared, "name": "Notes", "writable": True}).status_code == 201
    assert shared() == {reference, again_shared}


def test_machine_key_change_is_authenticated_fenced_and_idempotent(database, api, repository):
    from tests.platform.hosts.native.support import register_device, signed_refresh

    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    device, old = register_device(client, actor, owner, name="CNM")
    other, untrusted = register_device(client, actor, owner, name="CNM")
    new = Ed25519PrivateKey.generate()
    actor["id"] = owner
    actor["session"] = str(uuid4())
    folder = str(uuid4())
    base = "/api/v1/hosts/devices"
    assert client.post(f"{base}/{device}/folders", json={
        "folder_id": folder, "name": "project", "writable": True}).status_code == 201

    def machine():
        devices = {d["id"]: d for d in client.get("/api/v1/hosts").json()["devices"]}
        assert set(devices) == {device, other}
        assert not devices[other]["folders"]
        return devices[device]

    def request(body):
        return client.post(base, json=body)

    assert request(signed_refresh(owner, device, old, old, name="Changed")).status_code == 201
    assert machine()["name"] == "Changed"
    before = machine()["folders"]
    assert before[0]["id"] == folder
    transition = signed_refresh(owner, device, old, new)
    assert request({**transition, "name": "tampered"}).status_code == 403
    assert request(signed_refresh(owner, device, old, new, timestamp=1)).status_code == 401
    assert request(signed_refresh(owner, device, untrusted, new)).status_code == 403
    assert request(signed_refresh(owner, device, old, untrusted)).status_code == 409
    bad = signed_refresh(owner, device, old, new)
    bad["refresh"]["successor_signature"] = bad["refresh"]["signature"]
    assert request(bad).status_code == 403
    actor["id"] = stranger
    assert request(signed_refresh(stranger, device, old, new)).status_code == 403
    actor["id"] = owner
    with ExitStack() as sockets:
        connect(client, sockets, owner, device, old)
        route, = machine()["routes"]
        assert route["kind"] == "relay" and route["instance_id"] == BOOT
        assert request(transition).json() == {"device_id": device}
        assert machine()["routes"] == []
        # A consumed proof waiting to open a socket before the rotation
        # cannot reinstall the fenced route after the key change.
        from postgrest.exceptions import APIError
        with pytest.raises(APIError) as rejected:
            repository.command("host_connection_open", p_device=device, p_epoch=route["epoch"],
                               p_gateway="stale", p_lease_seconds=30, p_protocol=1,
                               p_boot_id=BOOT, p_app_version="1.0")
        assert rejected.value.code == "42501"
        assert machine()["folders"] == before
        assert device_challenge(client, owner, device, old).status_code == 401
        assert request({"public_key": transition["refresh"]["previous_key"],
                        "name": "stale", "platform": "win32"}).status_code == 403
        assert request(signed_refresh(owner, device, new, old)).status_code == 403
        assert request(signed_refresh(owner, device, old, Ed25519PrivateKey.generate())).status_code == 403
        connect(client, sockets, owner, device, new)
        updated = machine()
        assert updated["routes"][0]["epoch"] != route["epoch"]
        assert request(transition).json() == {"device_id": device}
        assert machine() == updated
        assert client.delete(f"{base}/{device}").json()["revoked"]
        assert request(transition).status_code == 403
        assert device_challenge(client, owner, device, new).status_code == 403


def test_home_requires_signing_desktop_and_never_overrides_a_path_choice(database, api, repository):
    from fastapi import HTTPException
    from src.platform.hosts.agent_client import resolve_host_target

    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    device = client.post("/api/v1/hosts/devices", json={
        "public_key": public, "name": "CNM", "platform": "win32"}).json()["device_id"]
    url = f"/api/v1/hosts/devices/{device}/folders"
    folder = str(uuid4())

    def request(identity, mode="initial"):
        timestamp = int(time.time())
        message = f"puppyone-personal-home-v1\n{owner}\n{device}\n{identity}\n{mode}\n{timestamp}"
        return dict(name="Home", writable=True, folder_id=identity, personal_home=mode, timestamp=timestamp,
                    signature=base64.b64encode(key.sign(message.encode())).decode())

    body = request(folder)
    actor["id"] = stranger
    assert client.post(url, json=body).status_code == 403
    actor["id"] = owner
    assert client.post(url, json={**body, "personal_home": "selected"}).status_code == 403
    assert client.post(url, json={**body, "folder_id": str(uuid4())}).status_code == 403
    assert client.post(url, json={**body, "path": "C:/"}).status_code == 422
    for _ in range(2):
        assert client.post(url, json=body).json() == {"folder_id": folder, "is_home": True}
    [machine] = client.get("/api/v1/hosts").json()["devices"]
    [home] = machine["folders"]
    assert home["is_home"] and home["id"] == folder
    assert home["capabilities"] == ["folder.read", "folder.write", "folder.agent"]
    with pytest.raises(HTTPException) as error:
        resolve_host_target(owner, device, repository=repository)
    assert error.value.detail["code"] == "host_agent_folder_unavailable"
    assert client.delete(f"{url}/{folder}").json() == {"removed": True}
    assert client.post(url, json=body).status_code == 409
    assert client.post(url, json=request(str(uuid4()))).json() == {"skipped": True}
    # A normal folder named Home is never special. Selecting home again is explicit.
    named = str(uuid4())
    assert client.post(url, json={"folder_id": named, "name": "Home"}).status_code == 201
    assert client.post(url, json=request(str(uuid4()))).json() == {"skipped": True}
    new = str(uuid4())
    assert client.post(url, json=request(new, "selected")).json() == {"folder_id": new, "is_home": True}
    [machine] = client.get("/api/v1/hosts").json()["devices"]
    assert [f["id"] for f in machine["folders"] if f.get("is_home")] == [new]


def test_signed_attachments_are_visible_offline_without_opening_the_host(database, api):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes_raw()).decode()
    device = client.post("/api/v1/hosts/devices", json={
        "public_key": public, "name": "Mac", "platform": "darwin"}).json()["device_id"]
    url = f"/api/v1/hosts/devices/{device}/attachments"

    def change(item, action):
        timestamp = int(time.time())
        message = (f"puppyone-attachment-v1\n{owner}\n{device}\n{item['id']}\n{action}\n"
                   f"phone\n{item['adapter']}\n{timestamp}\n{item['name']}")
        body = {**item, "action": action, "timestamp": timestamp,
                "signature": base64.b64encode(key.sign(message.encode())).decode()}
        return client.post(url, json=body)

    items = [dict(id=str(uuid4()), name=name, adapter=adapter, kind="phone")
             for name, adapter in [("iPhone", "apple_mirroring"), ("Pixel", "adb"), ("Pixel", "adb")]]
    for item in items:
        assert change(item, "add").json() == {"id": item["id"], "removed": False}
    actor["id"] = stranger
    assert client.get("/api/v1/hosts").json()["devices"] == []
    assert change(items[0], "remove").status_code == 403
    actor["id"] = owner
    row, = client.get("/api/v1/hosts").json()["devices"]
    assert not row["online"] and row["attachments"] == items
    assert change(items[1], "remove").json()["removed"]
    assert change(items[1], "add").json()["removed"]
    assert client.get("/api/v1/hosts").json()["devices"][0]["attachments"] == [items[0], items[2]]
