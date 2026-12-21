"""Native PostgreSQL 17 + PostgREST tests: a new cloud computer's Host enrolls itself.

ADR-025 decision A: every new cloud computer carries a PuppyOne Host. No
person is signed in on it, so the Cloud hands the machine a one-time
enrollment code when it is created; the Host proves the code once, with its
own public key, and becomes a device of the computer's owner sharing its
workspace (the owner's other computers run Agents there). The machine row
remembers which device is its Host.
"""

import base64
import time
from uuid import uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from src.platform.hosts.enrollment import HostEnrollments
from tests.platform.hosts.native.support import users

ENROLL = "/api/v1/hosts/devices/enroll"
FULL = ["folder.read", "folder.write", "folder.shell", "folder.git", "folder.agent"]


def _public_key() -> str:
    key = Ed25519PrivateKey.generate().public_key()
    raw = key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(raw).decode()


def _machine(database, owner) -> str:
    machine = str(uuid4())
    database.sql(
        "INSERT INTO public.cloud_workbenches(id, user_id, project_id, name, target_ref) VALUES "
        f"('{machine}', '{owner}', 'project-{machine[:8]}', 'Cloud computer', 'refs/heads/main');")
    return machine


def _enroll(client, code, key, folder=None, name="Cloud computer"):
    return client.post(ENROLL, json={
        "code": code, "public_key": key, "name": name,
        "folder_id": folder or str(uuid4()), "folder_name": "workspace"})


def test_a_new_cloud_computers_host_enrolls_once_as_its_owners_device(api, database, repository):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    machine = _machine(database, owner)
    enrollments = HostEnrollments(repository)
    code = enrollments.issue(owner, machine)
    assert len(code) >= 40

    key, folder = _public_key(), str(uuid4())
    actor["id"] = None  # nobody is signed in on a cloud computer
    enrolled = _enroll(client, code, key, folder)
    assert enrolled.status_code == 201, enrolled.text
    device = enrolled.json()["device_id"]
    assert enrolled.json() == {"device_id": device, "owner_user_id": owner, "folder_id": folder}

    # The machine row remembers its Host; the owner sees the computer and its
    # workspace, ready for Agents from the owner's other computers.
    assert database.sql(
        f"SELECT host_device_id FROM public.cloud_workbenches WHERE id='{machine}';") == device
    actor["id"] = owner
    devices = client.get("/api/v1/hosts").json()["devices"]
    mine = next(d for d in devices if d["id"] == device)
    assert mine["platform"] == "linux"
    assert mine["device_id"] == f"vm:project-{machine[:8]}"
    assert mine["registration_id"] == device
    shared = next(f for f in mine["folders"] if f["id"] == folder)
    assert sorted(shared["capabilities"]) == sorted(FULL)
    actor["id"] = None

    # A lost reply: the same key gets the same answer (another folder id is ignored).
    again = _enroll(client, code, key)
    assert (again.status_code, again.json()) == (201, enrolled.json())
    # The code is spent for any other key.
    assert _enroll(client, code, _public_key()).status_code == 403
    # The machine has its Host: there is no code to give any more.
    assert enrollments.issue(owner, machine) is None
    # Nothing else was registered.
    assert database.sql(
        f"SELECT count(*) FROM public.host_devices WHERE owner_user_id='{owner}';") == "1"


def test_only_a_fresh_code_for_an_existing_machine_enrolls(api, database, repository):
    client, _actor = api
    owner = str(uuid4())
    users(database, owner)
    machine = _machine(database, owner)
    enrollments = HostEnrollments(repository)

    assert _enroll(client, "not-a-code-" + "x" * 40, _public_key()).status_code == 403

    expired = enrollments.issue(owner, machine)
    database.sql("UPDATE public.host_enrollments SET expires_at = clock_timestamp() - interval '1 second';")
    assert _enroll(client, expired, _public_key()).status_code == 403

    # A newer code replaces the machine's open one.
    first = enrollments.issue(owner, machine)
    second = enrollments.issue(owner, machine)
    assert _enroll(client, first, _public_key()).status_code == 403
    assert _enroll(client, second, _public_key()).status_code == 201

    # A machine that is not the owner's has no code to give.
    stranger = str(uuid4())
    users(database, stranger)
    try:
        enrollments.issue(stranger, machine)
    except Exception as error:  # noqa: BLE001 - the HTTP mapping is the service's
        assert getattr(error, "status_code", None) == 403
    else:
        raise AssertionError("a stranger was given a code for someone else's machine")

    # Codes are kept only as hashes.
    assert database.sql(
        f"SELECT count(*) FROM public.host_enrollments WHERE code_hash = '{second}';") == "0"


def test_enrollment_tables_are_service_only(database):
    for table in ("host_enrollments",):
        assert database.sql(
            f"SELECT has_table_privilege('authenticated', 'public.{table}', 'SELECT');") == "f"
    assert database.sql(
        "SELECT has_function_privilege('authenticated', "
        "'public.host_device_enroll(text, bytea, text, uuid, text)', 'EXECUTE');") == "f"


def test_cloud_enrollment_cannot_become_a_personal_machine_via_repair(api, database, repository):
    from tests.platform.hosts.native.support import signed_refresh

    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    machine = _machine(database, owner)
    code = HostEnrollments(repository).issue(owner, machine)
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    device = _enroll(client, code, public).json()["device_id"]
    actor["id"] = owner
    body = signed_refresh(owner, device, key, Ed25519PrivateKey.generate())
    assert client.post("/api/v1/hosts/devices", json=body).status_code == 403
    assert database.sql(
        f"SELECT host_device_id FROM public.cloud_workbenches WHERE id='{machine}';") == device


def test_home_is_not_an_enrollment_capability(database, api, repository):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    machine = _machine(database, owner)
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
    code = HostEnrollments(repository).issue(owner, machine)
    actor["id"] = None
    device = _enroll(client, code, public).json()["device_id"]
    actor["id"] = owner
    folder = str(uuid4())
    timestamp = int(time.time())
    message = f"puppyone-personal-home-v1\n{owner}\n{device}\n{folder}\nselected\n{timestamp}"
    body = dict(name="Home", writable=True, folder_id=folder, personal_home="selected", timestamp=timestamp,
                signature=base64.b64encode(key.sign(message.encode())).decode())
    assert client.post(f"/api/v1/hosts/devices/{device}/folders", json=body).status_code == 403
