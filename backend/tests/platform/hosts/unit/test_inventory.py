"""Owner admission and request validation for the unexposed transport inventory."""

import base64
import re
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.platform.auth.dependencies import get_current_user
from src.platform.hosts import repository as host_repository
from src.platform.hosts.router import (
    get_gateway,
    get_host_service,
    require_host_devices_enabled,
    router,
)
from src.platform.hosts.service import HostService

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
DEVICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
FOLDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


class FakeRepository:
    def __init__(self):
        self.calls = []
        self.devices = []

    def command(self, name, **params):
        self.calls.append((name, params))
        return {"host_device_register_session": DEVICE, "host_folder_register": FOLDER,
                "host_device_catalog": self.devices, "host_device_revoke": True,
                "host_folder_remove": True}[name]


class FakeGateway:
    def __init__(self):
        self.disconnected = []

    async def disconnect(self, device):
        self.disconnected.append(str(device))


def make_client(user=None):
    repository = FakeRepository()
    app = FastAPI()
    app.include_router(router)
    signed_in = user or SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: signed_in
    app.dependency_overrides[require_host_devices_enabled] = lambda: None
    app.dependency_overrides[get_host_service] = lambda: HostService(repository)
    gateway = FakeGateway()
    app.dependency_overrides[get_gateway] = lambda: gateway
    client = TestClient(app)
    client.gateway = gateway
    return client, repository


def test_inventory_disabled_by_default():
    app = FastAPI()
    app.include_router(router)
    response = TestClient(app).get("/api/v1/hosts")
    assert response.status_code == 404


def test_device_registration_uses_current_human_and_bytea_key():
    client, repository = make_client()
    key = base64.b64encode(bytes(range(32))).decode()
    response = client.post("/api/v1/hosts/devices", json={"public_key": key,
                                                           "name": "Mac", "platform": "darwin"})
    assert response.status_code == 201
    assert response.json() == {"device_id": DEVICE}
    assert repository.calls == [("host_device_register_session", {"p_owner": OWNER,
        "p_key": "\\x" + bytes(range(32)).hex(), "p_name": "Mac", "p_platform": "darwin",
        "p_session": None})]


def test_bad_public_key_and_unexpected_fields_fail_before_repository():
    client, repository = make_client()
    assert client.post("/api/v1/hosts/devices", json={"public_key": "A" * 44,
        "name": "Mac", "platform": "darwin"}).status_code == 400
    assert client.post("/api/v1/hosts/devices", json={"public_key": "A" * 44,
        "name": "Mac", "platform": "darwin", "owner": DEVICE}).status_code == 422
    assert repository.calls == []


def test_folder_defaults_read_only_and_never_accepts_a_path():
    client, repository = make_client()
    response = client.post(f"/api/v1/hosts/devices/{DEVICE}/folders", json={"folder_id": FOLDER, "name": "Notes"})
    assert response.status_code == 201
    assert repository.calls == [("host_folder_register", {"p_owner": OWNER,
        "p_device": DEVICE, "p_folder": FOLDER, "p_name": "Notes", "p_capabilities": ["folder.read"]})]
    assert client.post(f"/api/v1/hosts/devices/{DEVICE}/folders",
                       json={"folder_id": FOLDER, "name": "Notes", "path": "/Users/private"}).status_code == 422
    assert len(repository.calls) == 1


def test_catalog_and_revoke_use_authenticated_owner():
    client, repository = make_client()
    assert client.get("/api/v1/hosts").json() == {"devices": [], "gateway_url": None}
    assert client.delete(f"/api/v1/hosts/devices/{DEVICE}").json() == {"revoked": True}
    assert repository.calls[-1] == ("host_device_revoke", {"p_owner": OWNER, "p_device": DEVICE})
    assert client.gateway.disconnected == [str(UUID(DEVICE))]


def test_repository_allows_every_host_rpc_the_module_calls():
    """Fakes bypass the allowlist; pin it to the migration and to every caller."""
    backend = Path(__file__).resolve().parents[4]
    called = set()
    for source in (backend / "src/platform/hosts").glob("*.py"):
        if source.name != "repository.py":
            # Every RPC name passed to repository.command(...) / run_blocking(command, ...).
            called |= set(re.findall(r"command[(,]\s*(?:self\.repository,\s*)?[\"'](host_[a-z_]+)[\"']",
                                     source.read_text()))
    migrations = "".join(path.read_text() for path in sorted(
        (backend.parent / "supabase/migrations").glob("*_expand_*host*.sql")))
    # host_capability_for and host_session_retired are internal helpers, never called by the service.
    defined = set(re.findall(r"CREATE (?:OR REPLACE )?FUNCTION public\.(host_[a-z_]+)\(", migrations)) \
        - {"host_capability_for", "host_session_retired"}
    assert "host_file_event_record" in called
    assert called <= host_repository.HOST_COMMANDS
    assert defined == host_repository.HOST_COMMANDS

    class Client:
        def __init__(self):
            self.names = []

        def rpc(self, name, params):
            self.names.append(name)
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=True))

    client = Client()
    for name in sorted(defined):
        assert host_repository.HostRepository(client).command(name) is True
    assert client.names == sorted(defined)


def test_hosts_serve_only_a_persons_own_sign_in():
    """Anonymous sessions and anything that is not a person's sign-in never reach a computer."""
    for user in (SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=True),
                 SimpleNamespace(user_id=OWNER, role="anon", is_anonymous=False),
                 SimpleNamespace(user_id=OWNER, role="service_role", is_anonymous=False)):
        client, repository = make_client(user)
        for response in (client.get("/api/v1/hosts"),
                         client.post("/api/v1/hosts/devices", json={"public_key": "A" * 44, "name": "Mac",
                                                                    "platform": "darwin"}),
                         client.post(f"/api/v1/hosts/devices/{DEVICE}/ssh-certificate",
                                     json={"public_key": "ssh-ed25519 " + "A" * 68})):
            assert (response.status_code, response.json()["detail"]) == (403, {"code": "person_required"})
        assert repository.calls == []


def test_machine_inventory_keeps_same_name_paths_separate_without_disclosing_roots():
    client, repository = make_client()
    paths = [
        {"id": FOLDER, "name": "site", "state": "active", "revision": 1,
         "capabilities": ["folder.read"]},
        {"id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "name": "site", "state": "active",
         "revision": 2, "capabilities": ["folder.read", "folder.write", "folder.agent"]},
    ]
    repository.devices = [{
        "id": DEVICE, "platform": "win32", "online": False, "name": "PC",
        "sharing_scope": "whole", "home": "private", "protocol": 1,
        "folders": [{**path, "root_path": "private", "display_path": "private"} for path in paths],
    }]
    result = client.get("/api/v1/hosts")
    assert result.status_code == 200
    assert result.headers["cache-control"] == "no-store"
    assert repository.calls == [("host_device_catalog", {"p_owner": OWNER})]
    assert result.json()["devices"] == [{
        "id": DEVICE, "platform": "win32", "online": False, "name": "PC",
        "sharing_scope": "folders", "protocol": 1, "folders": paths,
    }]


def test_same_name_devices_are_visible_without_paths_and_cloud_links_use_ids_only():
    client, repository = make_client()
    calls = []

    def linked(owner, ids):
        calls.append((owner, ids))
        return {FOLDER}

    client.app.dependency_overrides[get_host_service] = lambda: HostService(repository, cloud_devices=linked)
    repository.devices = [
        {"id": DEVICE, "name": "Mac", "state": "active", "online": True,
         "managed_by": "cloud", "folders": [], "root_path": "private"},
        {"id": FOLDER, "name": "Mac", "state": "active", "online": False, "folders": None},
        {"id": OWNER, "state": "revoked", "online": True},
    ]
    response = client.get("/api/v1/hosts")
    assert response.status_code == 200
    assert calls == [(OWNER, [DEVICE, FOLDER])]
    assert response.json()["devices"] == [
        {"id": DEVICE, "name": "Mac", "state": "active", "online": True,
         "sharing_scope": "folders", "folders": []},
        {"id": FOLDER, "name": "Mac", "state": "active", "online": False,
         "sharing_scope": "folders", "managed_by": "cloud", "folders": []},
    ]


def test_cloud_link_lookup_failure_preserves_the_device_lease_without_adding_access():
    client, repository = make_client()

    def unavailable(_owner, _ids):
        raise TimeoutError

    client.app.dependency_overrides[get_host_service] = lambda: HostService(
        repository, cloud_devices=unavailable
    )
    repository.devices = [{"id": DEVICE, "state": "active", "online": True}]
    assert client.get("/api/v1/hosts").json()["devices"] == [
        {"id": DEVICE, "state": "active", "online": True, "sharing_scope": "folders", "folders": []}
    ]


def test_device_exec_catalog_joins_only_online_registrations_and_fails_closed(monkeypatch):
    from src.platform.hosts.routing import ForwardingRoute
    import httpx

    client, repository = make_client()
    repository.devices = [
        {"id": DEVICE, "state": "active", "online": True, "folders": []},
        {"id": FOLDER, "state": "active", "online": False, "folders": []},
    ]
    route = ForwardingRoute("https://gateway.example", "internal-only")
    monkeypatch.setattr("src.platform.hosts.router.get_route", lambda: route)
    received = []

    def reply(request):
        assert request.url.path == f"/internal/hosts/exec-grants/{OWNER}"
        assert request.headers["X-PuppyOne-Device-Gateway"] == "internal-only"
        assert request.content == f'["{DEVICE}"]'.encode()
        received.append(request)
        return httpx.Response(200 if len(received) == 1 else 404, json={DEVICE: OWNER, FOLDER: DEVICE})

    with httpx.Client(transport=httpx.MockTransport(reply)) as inventory:
        monkeypatch.setattr(route, "inventory", inventory)
        active, offline = client.get("/api/v1/hosts").json()["devices"]
        assert active["exec_grant"] == OWNER and "exec_grant" not in offline
        assert "exec_grant" not in client.get("/api/v1/hosts").json()["devices"][0]


def test_attachment_changes_require_proof_of_the_exact_host_and_content():
    import time

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    client, repo = make_client()
    key = Ed25519PrivateKey.generate()
    now = int(time.time())
    route = f"/api/v1/hosts/devices/{DEVICE}/attachments"
    message = f"puppyone-attachment-v1\n{OWNER}\n{DEVICE}\n{FOLDER}\nadd\nphone\nadb\n{now}\nPixel".encode()
    body = dict(id=FOLDER, action="add", kind="phone", adapter="adb", name="Pixel", timestamp=now,
                signature=base64.b64encode(key.sign(message)).decode())

    def command(name, **params):
        assert params["p_owner"] == OWNER
        if name == "host_device_key":
            return {"public_key": key.public_key().public_bytes_raw().hex()}
        assert name == "host_attachment_apply" and params["p_device"] == DEVICE and params["p_id"] == FOLDER
        return {"id": FOLDER, "removed": False}

    repo.command = command
    assert client.post(route, json=body).json() == {"id": FOLDER, "removed": False}
    for changes in ({"name": "Renamed"}, {"action": "remove"}, {"adapter": "apple_mirroring"}, {"id": OWNER}):
        assert client.post(route, json={**body, **changes}).status_code == 403
    assert client.post(route, json={**body, "source": "serial"}).status_code == 422
    assert client.post(route, json={**body, "timestamp": 0}).status_code == 401


def test_catalog_exposes_only_attachment_metadata_even_offline():
    client, repo = make_client()
    item = dict(id=FOLDER, kind="phone", adapter="adb", name="Phone")
    repo.devices = [dict(id=DEVICE, online=False, attachments=[{**item, "source": "serial", "control": True}])]
    assert client.get("/api/v1/hosts").json()["devices"][0]["attachments"] == [item]
