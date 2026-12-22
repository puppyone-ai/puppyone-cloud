"""SSH certificates and byte tunnels on real PostgreSQL 17 + PostgREST.

The gateway admits a tunnel like a folder request and then relays bytes it
does not interpret; the SSH session inside ends on the host.
"""

import base64
import time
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
from tests.platform.hosts.native.support import _exit, caller_headers, client_registration, connect, users


@pytest.fixture
def scene(database, api, monkeypatch):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    authority = HostSshAuthority()
    monkeypatch.setattr(hosts_router, "host_ssh_authority", lambda: authority)

    class Auth:
        def get_current_user(self, token):
            identities = {"owner-token": owner, "stranger-token": stranger}
            if token not in identities:
                raise ValueError("bad token")
            return CurrentUser(user_id=identities[token], role="authenticated", session_id=actor.get("session"))

    monkeypatch.setattr(auth_dependencies, "get_auth_service", lambda: Auth())
    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    raw = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    device = client.post("/api/v1/hosts/devices", json={"public_key": base64.b64encode(raw).decode(),
                                                       "name": "Mac", "platform": "darwin"}).json()["device_id"]
    folder = str(uuid4())
    assert client.post(f"/api/v1/hosts/devices/{device}/folders",
                       json={"folder_id": folder, "name": "Notes"}).status_code == 201
    caller_key = Ed25519PrivateKey.generate()
    caller_raw = caller_key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    caller_device = client.post("/api/v1/hosts/devices", json={"public_key": base64.b64encode(caller_raw).decode(),
                                                               "name": "Mac B", "platform": "darwin"}).json()["device_id"]
    actor["id"] = stranger
    stranger_key = Ed25519PrivateKey.generate()
    stranger_raw = stranger_key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    stranger_device = client.post("/api/v1/hosts/devices", json={"public_key": base64.b64encode(stranger_raw).decode(),
                                                                 "name": "Stranger", "platform": "darwin"}).json()["device_id"]
    actor["id"] = owner
    return {"client": client, "actor": actor, "owner": owner, "stranger": stranger, "key": key, "raw": raw,
            "device": device, "folder": folder, "authority": authority,
            "caller_device": caller_device, "caller_key": caller_key,
            "stranger_device": stranger_device, "stranger_key": stranger_key}


def test_exec_proof_cannot_be_replayed_as_desktop_or_for_another_target(scene):
    device, folder = scene["device"], scene["folder"]
    public = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
    headers = caller_headers(scene["owner"], scene["caller_device"], scene["caller_key"],
                             "ssh-certificate", f"exec-v1:{device}:{folder}:{public}")
    url = f"/api/v1/hosts/devices/{device}/ssh-certificate"
    post = scene["client"].post
    body = {"public_key": public, "exec_folder_id": folder}
    response = post(url, json=body, headers=headers)
    assert response.status_code == 200, response.text
    cert = asyncssh.import_certificate(response.json()["certificate"])
    assert cert._key_id == f"exec-v1:{scene['owner']}:{folder}"
    assert post(url, json={"public_key": public}, headers=headers).status_code == 401
    assert post(url, json={**body, "exec_folder_id": str(uuid4())}, headers=headers).status_code == 401
    assert post(url, json={**body, "public_key": public + "x"}, headers=headers).status_code == 401


def test_read_proof_cannot_be_replayed_as_desktop_or_for_another_target(scene):
    device, folder = scene["device"], scene["folder"]
    public = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
    headers = caller_headers(scene["owner"], scene["caller_device"], scene["caller_key"],
                             "ssh-certificate", f"read-v1:{device}:{folder}:{public}")
    url = f"/api/v1/hosts/devices/{device}/ssh-certificate"
    post = scene["client"].post
    body = {"public_key": public, "read_folder_id": folder}
    response = post(url, json=body, headers=headers)
    assert response.status_code == 200, response.text
    cert = asyncssh.import_certificate(response.json()["certificate"])
    assert cert._key_id == f"read-v1:{scene['owner']}:{folder}"
    assert post(url, json={"public_key": public}, headers=headers).status_code == 401
    assert post(url, json={**body, "read_folder_id": str(uuid4())}, headers=headers).status_code == 401
    assert post(url, json={**body, "public_key": public + "x"}, headers=headers).status_code == 401
    assert post(url, json={"public_key": public, "exec_folder_id": folder}, headers=headers).status_code == 401
    assert post(url, json={**body, "exec_folder_id": folder}, headers=headers).status_code == 422



def test_certificates_are_short_lived_and_only_for_the_owners_own_device(scene):
    client, actor, device = scene["client"], scene["actor"], scene["device"]
    owner, caller_device, caller_key = scene["owner"], scene["caller_device"], scene["caller_key"]
    [ca_text] = client.get("/api/v1/hosts/ssh-authority").json()["keys"]
    user_key = asyncssh.generate_private_key("ssh-ed25519")
    user_public = user_key.export_public_key("openssh").decode().strip()
    # Unsigned request is rejected (401 device_proof_required).
    assert client.post(f"/api/v1/hosts/devices/{device}/ssh-certificate",
                       json={"public_key": user_public}).status_code == 401
    hdrs = caller_headers(owner, caller_device, caller_key, "ssh-certificate", device)
    issued = client.post(f"/api/v1/hosts/devices/{device}/ssh-certificate",
                         json={"public_key": user_public}, headers=hdrs)
    assert issued.status_code == 200, issued.text
    body = issued.json()
    certificate = asyncssh.import_certificate(body["certificate"])
    assert certificate.principals == [device]
    assert certificate.signing_key.export_public_key("openssh").decode().strip() == ca_text.strip()
    assert certificate.key.export_public_key("openssh").decode().strip() == user_public
    assert 0 < certificate._valid_before - time.time() <= 300
    assert body["valid_before"] == certificate._valid_before
    # The host key a client must see is the device's registered key.
    assert asyncssh.import_public_key(body["host_key"]).public_data[-32:] == scene["raw"]

    assert client.post(f"/api/v1/hosts/devices/{device}/ssh-certificate",
                       json={"public_key": "ssh-rsa " + "A" * 80}, headers=hdrs).status_code == 422
    actor["id"] = scene["stranger"]
    stranger_hdrs = caller_headers(scene["stranger"], scene["stranger_device"], scene["stranger_key"],
                                   "ssh-certificate", device)
    assert client.post(f"/api/v1/hosts/devices/{device}/ssh-certificate",
                       json={"public_key": user_public}, headers=stranger_hdrs).status_code == 404
    actor["id"] = scene["owner"]
    assert client.delete(f"/api/v1/hosts/devices/{device}").status_code == 200
    assert client.post(f"/api/v1/hosts/devices/{device}/ssh-certificate",
                       json={"public_key": user_public}, headers=hdrs).status_code == 404


def test_tunnels_relay_bytes_only_for_the_owner_and_record_only_that_they_happened(database, scene):
    client, device, folder = scene["client"], scene["device"], scene["folder"]
    owner, caller_device, caller_key = scene["owner"], scene["caller_device"], scene["caller_key"]
    path = f"/api/v1/hosts/folders/{folder}/tunnel"
    def owner_hdrs():
        return caller_headers(owner, caller_device, caller_key, "tunnel", folder)
    def stranger_hdrs():
        return caller_headers(scene["stranger"], scene["stranger_device"], scene["stranger_key"], "tunnel", folder)
    with ExitStack() as sockets:
        with client.websocket_connect(path, subprotocols=["version.bearer.owner-token"], headers=owner_hdrs()) as offline:
            assert offline.receive_json() == {"type": "error", "code": "device_offline"}
        socket = connect(client, sockets, scene["owner"], device, scene["key"])
        with client.websocket_connect(path, subprotocols=["version.bearer.stranger-token"], headers=stranger_hdrs()) as denied:
            assert denied.receive_json() == {"type": "error", "code": "folder_unavailable"}
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(path, subprotocols=["version.bearer.nobody"], headers=owner_hdrs()) as anonymous:
                anonymous.receive_json()

        session = client.websocket_connect(path, subprotocols=["version.bearer.owner-token"], headers=owner_hdrs())
        tunnel = session.__enter__()
        sockets.callback(_exit, session)
        opened = socket.receive_json()
        assert opened["type"] == "tunnel_open" and opened["folder_id"] == folder
        stream = opened["stream"]
        socket.send_json({"type": "tunnel_opened", "stream": stream})
        assert tunnel.receive_json() == {"type": "ready"}

        # Bytes in both directions, untouched; large writes are chunked for the device socket.
        payload = bytes(range(256)) * 600
        tunnel.send_bytes(payload)
        received = b""
        while len(received) < len(payload):
            frame = socket.receive_json()
            assert frame["type"] == "tunnel_data" and frame["stream"] == stream
            received += base64.b64decode(frame["data"])
        assert received == payload
        socket.send_json({"type": "tunnel_data", "stream": stream,
                          "data": base64.b64encode(b"SSH-2.0-host").decode()})
        assert tunnel.receive_bytes() == b"SSH-2.0-host"

        # The host ends it: the client learns at once.
        socket.send_json({"type": "tunnel_close", "stream": stream})
        with pytest.raises(WebSocketDisconnect):
            tunnel.receive_bytes()

        # A host that refuses (for example a folder it no longer shares) says why.
        with client.websocket_connect(path, subprotocols=["version.bearer.owner-token"], headers=owner_hdrs()) as refused:
            again = socket.receive_json()
            socket.send_json({"type": "tunnel_refused", "stream": again["stream"], "error": "folder_unavailable"})
            assert refused.receive_json() == {"type": "error", "code": "folder_unavailable"}

    outcomes = database.sql(
        "SELECT string_agg(outcome, ',' ORDER BY id) FROM public.host_file_events "
        f"WHERE device_id='{device}' AND operation='tunnel';")
    assert outcomes == "intended,succeeded,intended,failed"


def test_a_client_leaving_closes_its_tunnel_on_the_host_and_never_the_device_socket(database, scene):
    client, device, folder = scene["client"], scene["device"], scene["folder"]
    owner_hdrs = caller_headers(scene["owner"], scene["caller_device"], scene["caller_key"], "tunnel", folder)
    path = f"/api/v1/hosts/folders/{folder}/tunnel"
    with ExitStack() as sockets:
        socket = connect(client, sockets, scene["owner"], device, scene["key"])
        with client.websocket_connect(path, subprotocols=["version.bearer.owner-token"], headers=owner_hdrs) as tunnel:
            stream = socket.receive_json()["stream"]
            socket.send_json({"type": "tunnel_opened", "stream": stream})
            assert tunnel.receive_json() == {"type": "ready"}
        assert socket.receive_json() == {"type": "tunnel_close", "stream": stream}
        # The device socket is still the same, serving the next request.
        socket.send_json({"type": "heartbeat"})
        assert socket.receive_json() == {"type": "heartbeat_ack"}


def test_revoking_the_android_caller_cuts_its_tunnel_but_not_the_host(scene):
    client, folder, owner = scene["client"], scene["folder"], scene["owner"]
    scene["actor"]["session"] = str(uuid4())
    key = Ed25519PrivateKey.generate()
    result = client.post("/api/v1/hosts/clients", json=client_registration(key, owner, "android"))
    client_id = result.json()["client_id"]
    headers = caller_headers(owner, "client:" + client_id, key, "tunnel", folder)
    path = f"/api/v1/hosts/folders/{folder}/tunnel"
    with ExitStack() as sockets:
        host = connect(client, sockets, owner, scene["device"], scene["key"])
        with client.websocket_connect(path, subprotocols=["version.bearer.owner-token"], headers=headers) as tunnel:
            stream = host.receive_json()["stream"]
            host.send_json({"type": "tunnel_opened", "stream": stream})
            assert tunnel.receive_json() == {"type": "ready"}
            proof = caller_headers(owner, "client:" + client_id, key, "revoke-client", client_id)
            assert client.delete(f"/api/v1/hosts/clients/{client_id}", headers=proof).json()["revoked"]
            with pytest.raises(WebSocketDisconnect) as closed:
                tunnel.receive_bytes()
            assert closed.value.code == 4004
        assert host.receive_json() == {"type": "tunnel_close", "stream": stream}
        host.send_json({"type": "heartbeat"})
        assert host.receive_json() == {"type": "heartbeat_ack"}


def test_a_tunnel_that_falls_behind_ends_without_buffering_without_limit():
    import asyncio

    from src.platform.hosts.tunnel import MAX_QUEUED_BYTES, Tunnel

    async def scenario():
        tunnel = Tunnel("t", uuid4(), asyncio.get_running_loop().create_future())
        chunk = b"x" * (1024 * 1024)
        for _ in range(MAX_QUEUED_BYTES // len(chunk)):
            tunnel.deliver(chunk)
        assert not tunnel.closed
        tunnel.deliver(chunk)
        assert tunnel.closed
        tunnel.deliver(chunk)  # ignored once closed
        items = []
        while not tunnel.queue.empty():
            items.append(tunnel.queue.get_nowait())
        assert items[-1] is None and len(items) == MAX_QUEUED_BYTES // len(chunk) + 1

    asyncio.run(scenario())
