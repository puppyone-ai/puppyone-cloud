"""Shared by the native hosts tests: a real PostgreSQL 17 database, the owner, and a simulated device."""

import base64
import shutil
import socket as socket_module
import subprocess
import threading
import time
from contextlib import contextmanager, suppress
from pathlib import Path
from uuid import uuid4

import uvicorn

from src.platform.hosts.connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    caller_request_message,
    device_request_message,
    proof_message,
)

ROOT = Path(__file__).resolve().parents[5]
PSQL = str(
    Path(shutil.which("postgres") or "/opt/homebrew/opt/postgresql@17/bin/postgres").with_name("psql")
)


class Database:
    def __init__(self, url):
        self.url = url

    def sql(self, statement):
        result = subprocess.run([PSQL, self.url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
                                input=statement, capture_output=True, text=True, timeout=60)
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()


def users(database, *identities):
    database.sql("INSERT INTO auth.users(id) VALUES " + ",".join(f"('{value}')" for value in identities) + ";")

def register_device(client, actor, owner, name="Cloud computer"):
    """Registers a Linux computer for ``owner`` and returns its id and key; afterwards
    no person is signed in, as on a headless Host that speaks for itself."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    actor["id"] = owner
    key = Ed25519PrivateKey.generate()
    public = base64.b64encode(
        key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode()
    response = client.post("/api/v1/hosts/devices",
                           json={"public_key": public, "name": name, "platform": "linux"})
    assert response.status_code == 201, response.text
    actor["id"] = None
    return response.json()["device_id"], key



BOOT = str(uuid4())


def client_registration(key, owner, platform="ios"):
    public = base64.b64encode(key.public_key().public_bytes_raw()).decode()
    now = int(time.time())
    payload = f"puppyone-client-v1\n{owner}\n{public}\n{platform}\n{now}\nPhone".encode()
    return dict(name="Phone", platform=platform, public_key=public, timestamp=now,
                signature=base64.b64encode(key.sign(payload)).decode())


def caller_headers(owner, device, key, scope: str, target: str, timestamp: int | None = None) -> dict[str, str]:
    """Signed headers proving the calling computer is an active device of ``owner``."""
    ts = int(time.time() if timestamp is None else timestamp)
    sig = base64.b64encode(
        key.sign(caller_request_message(owner, device, scope, target, ts))
    ).decode("ascii")
    return {
        CALLER_DEVICE_HEADER: str(device),
        CALLER_TIMESTAMP_HEADER: str(ts),
        CALLER_SIGNATURE_HEADER: sig,
    }


def device_challenge(client, owner, device, key):
    """A challenge requested the way a host does: signed by its device key, no human JWT."""
    timestamp = int(time.time())
    signature = base64.b64encode(key.sign(device_request_message(owner, device, timestamp))).decode()
    return client.post(f"/api/v1/hosts/devices/{device}/device-challenge",
                       json={"owner": owner, "timestamp": timestamp, "signature": signature})


def connect(client, sockets, owner, device, key, protocol=1):
    challenge = device_challenge(client, owner, device, key)
    assert challenge.status_code == 200, challenge.text
    body = challenge.json()
    signature = key.sign(proof_message(owner, device, body["challenge_id"], body["epoch"], body["nonce"]))
    session = client.websocket_connect(f"/api/v1/hosts/devices/{device}/connect")
    socket = session.__enter__()
    # The gateway closes these itself (replacement, revocation); exit best-effort.
    sockets.callback(_exit, session)
    socket.send_json({"owner": owner, "challenge_id": body["challenge_id"], "epoch": body["epoch"],
                      "nonce": body["nonce"], "signature": base64.b64encode(signature).decode(),
                      "protocol": protocol, "boot_id": BOOT, "app_version": "1.4.0"})
    if protocol != 1:
        return socket, body
    assert socket.receive_json() == {"type": "ready", "epoch": body["epoch"], "device_exec": 1, "apps": 1}
    return socket


def _exit(session):
    with suppress(Exception):
        session.__exit__(None, None, None)


# --- the API and the device_gateway as two real HTTP servers ---
SECRET = "f" * 48


def free_port():
    with socket_module.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


@contextmanager
def serve(app, port):
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning",
                                           lifespan="on", timeout_graceful_shutdown=1))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline and thread.is_alive(), "server did not start"
        time.sleep(0.05)
    try:
        yield f"127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(10)


def signed_refresh(owner, device, old, new, name="CNM", *, timestamp=None):
    from cryptography.hazmat.primitives import serialization

    def public(key):
        return base64.b64encode(key.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()

    timestamp = int(time.time()) if timestamp is None else timestamp
    before, after = public(old), public(new)
    payload = (f"puppyone-machine-v1\n{owner}\n{device}\n{before}\n{after}\n"
               f"win32\n{timestamp}\n{name}").encode()
    return {"public_key": after, "name": name, "platform": "win32",
            "refresh": {"device_id": device, "previous_key": before, "timestamp": timestamp,
                        "signature": base64.b64encode(old.sign(payload)).decode(),
                        "successor_signature": base64.b64encode(new.sign(payload)).decode()}}
