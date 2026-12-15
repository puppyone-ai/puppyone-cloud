"""No credentials, network or Supabase: real signing and wire encoding with local keys."""

import hashlib
import json
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import jwt
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, rsa
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from src.config import settings
from src.exception_handler import validation_exception_handler
from src.platform.auth.dependencies import get_current_user
from src.platform.hosts.mobile_push import MobilePushRegistration
from src.platform.hosts.push_delivery import PushDelivery
from src.platform.hosts.push_worker import dispatch_batch, start_push_worker
from src.platform.hosts.router import get_host_service, require_host_devices_enabled, router
from src.platform.hosts.service import HostService

OWNER = "11111111-1111-1111-1111-111111111111"
LOGIN = "22222222-2222-4222-8222-222222222222"
PATH = "/api/v1/hosts/mobile-push"
TOKEN = "ab" * 32


class Repository:
    update = None
    accept = True

    def command(self, rpc, **params):
        if rpc == "host_session_admit":
            return True
        assert rpc == "host_mobile_push_register"
        assert params["p_owner"] == OWNER and params["p_login"] == LOGIN
        self.update = params["p_update"]
        return self.accept


@pytest.fixture
def api(monkeypatch):
    for name, value in dict(MOBILE_PUSH_ENABLED=True, MOBILE_PUSH_KEYS=Fernet.generate_key().decode(),
                            MOBILE_PUSH_APNS_TEAM_ID="org", MOBILE_PUSH_APNS_KEY_ID="key",
                            MOBILE_PUSH_APNS_KEY_FILE="fixture", MOBILE_PUSH_APNS_SANDBOX=False).items():
        monkeypatch.setattr(settings, name, value)
    app = FastAPI()
    app.include_router(router)
    app.add_exception_handler(RequestValidationError, validation_exception_handler)
    repo = Repository()
    person = SimpleNamespace(user_id=OWNER, session_id=LOGIN, role="authenticated", is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: person
    app.dependency_overrides[require_host_devices_enabled] = lambda: None
    app.dependency_overrides[get_host_service] = lambda: HostService(repo)
    return TestClient(app), repo, person


def signed(owner=OWNER, revision=None, approvals=True, platform="apns", token=TOKEN, seed=7):
    key = ed25519.Ed25519PrivateKey.from_private_bytes(bytes([seed]) * 32)
    revision = revision or time.time_ns() // 1000
    digest = hashlib.sha256(token.encode()).hexdigest()
    message = f"puppyone-mobile-push-v1\n{owner}\n{platform}\n{digest}\n{revision}\n{int(approvals)}\n0\n\n\n"
    return {"platform": platform, "token": token, "approvals": approvals, "finished": False,
            "installation": key.public_key().public_bytes_raw().hex(), "revision": revision,
            "signature": key.sign(message.encode()).hex()}


def test_rust_registration_vector():
    assert signed(revision=123)["signature"] == (
        "1f05c098600c3ccb180b2c54fa952ea6b4baaee02e74abd499794a82bb9b8aa2"
        "79a8e51f78f24ad09bbeb366327f6f7cd8ec90468061f99d38d4e518a34d650d")


@pytest.mark.asyncio
async def test_disabled_never_starts_or_registers(api, monkeypatch):
    client, repo, _ = api
    monkeypatch.setattr(settings, "MOBILE_PUSH_ENABLED", False)
    assert await start_push_worker(settings) is None
    assert client.put(PATH, json=signed()).status_code == 404 and repo.update is None


def test_owner_sealed_token_preferences_replay_and_logout(api):
    client, repo, _ = api
    body = signed()
    assert TOKEN not in repr(MobilePushRegistration(**body))
    response = client.put(PATH, json=body)
    assert response.status_code == 204 and not response.content and response.headers["cache-control"] == "no-store"
    assert TOKEN not in str(repo.update) and "signature" not in repo.update
    assert Fernet(settings.MOBILE_PUSH_KEYS).decrypt(repo.update["sealed_token"].encode()).decode() == TOKEN
    assert repo.update["approvals"] and not repo.update["finished"]
    repo.accept = False
    assert client.put(PATH, json=body).status_code == 409
    repo.accept = True
    assert client.put(PATH, json=signed(approvals=False)).status_code == 204
    assert not {"token_hash", "sealed_token"} & repo.update.keys()


@pytest.mark.parametrize("change,status", [({"platform": "apns-sandbox"}, 403), ({"token": "bc" * 32}, 403),
                                            ({"activity": "live"}, 422), ({"finished": True}, 403),
                                            ({"installation": "11" * 32}, 403), ({"revision": 1}, 409),
                                            ({"token": "x" * 4097}, 422), ({"command": TOKEN}, 422)])
def test_rejected_inputs_do_not_echo_tokens(api, change, status):
    client, repo, _ = api
    response = client.put(PATH, json=signed() | change)
    assert response.status_code == status and repo.update is None
    assert TOKEN not in response.text and "x" * 4097 not in response.text


def test_ownership_environment_and_login_required(api):
    client, repo, user = api
    assert client.put(PATH, json=signed(owner=LOGIN)).status_code == 403
    assert client.put(PATH, json=signed(platform="apns-sandbox")).status_code == 503
    user.session_id = None
    assert client.put(PATH, json=signed()).status_code == 403
    user.is_anonymous = True
    assert client.put(PATH, json=signed()).status_code == 403
    assert repo.update is None


@pytest.fixture(scope="module")
def keys(tmp_path_factory):
    folder = tmp_path_factory.mktemp("providers")
    apple = ec.generate_private_key(ec.SECP256R1())
    google = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def pem(key):
        return key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()).decode()

    (folder / "apple").write_text(pem(apple))
    (folder / "google").write_text(json.dumps({"client_email": "fixture@example.org", "project_id": "puppy-fixture",
                                               "private_key": pem(google)}))
    return folder, apple.public_key(), google.public_key()


def provider(keys, send, sandbox=False):
    folder, _, _ = keys
    config = SimpleNamespace(MOBILE_PUSH_KEYS=Fernet.generate_key().decode(), MOBILE_PUSH_APNS_TOPIC="ai.puppyone.mobile",
                             MOBILE_PUSH_APNS_TEAM_ID="TEAM", MOBILE_PUSH_APNS_KEY_ID="ID", MOBILE_PUSH_APNS_SANDBOX=sandbox,
                             MOBILE_PUSH_APNS_KEY_FILE=str(folder / "apple"), MOBILE_PUSH_FCM_CREDENTIALS_FILE=str(folder / "google"))
    return PushDelivery(config, httpx.MockTransport(send))


def destination(adapter, platform="apns", activity=False, state="needs_approval"):
    return {"platform": platform, "sealed_token": adapter.keys.encrypt(TOKEN.encode()).decode(), "state": state,
            "activity": activity, "started_at": int(time.time()), "prompt": "/private", "requestId": "private"}


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox", [True, False])
async def test_apple_environments_signing_and_non_actionable_activity(keys, sandbox, caplog):
    def send(request):
        assert request.url.host == ("api.sandbox.push.apple.com" if sandbox else "api.push.apple.com")
        auth = request.headers["authorization"].split()[1]
        assert jwt.decode(auth, keys[1], algorithms=["ES256"])["iss"] == "TEAM"
        assert request.url.path == "/3/device/" + TOKEN
        body = json.loads(request.content)
        assert not any(key in str(body) for key in ("private", "command", "requestId", TOKEN))
        if request.headers["apns-push-type"] == "liveactivity":
            assert request.headers["apns-topic"].endswith(".push-type.liveactivity")
            assert body["aps"]["event"] == "end" and body["aps"]["content-state"]["state"] == "done"
        else:
            assert body["kind"] == "agent-update" and "category" not in body["aps"]
        return httpx.Response(200)

    adapter = provider(keys, send, sandbox)
    platform = "apns-sandbox" if sandbox else "apns"
    assert await adapter.deliver(destination(adapter, platform), str(uuid4())) == "sent"
    assert await adapter.deliver(destination(adapter, platform, True, "finished"), str(uuid4())) == "sent"
    assert await adapter.deliver(destination(adapter, "apns" if sandbox else "apns-sandbox"), str(uuid4())) == "discard"
    await adapter.close()
    assert TOKEN not in caplog.text


@pytest.mark.asyncio
async def test_fcm_oauth_cache_and_unregistered(keys):
    calls = []

    def send(request):
        from urllib.parse import parse_qs
        calls.append(request.url.host)
        if request.url.host == "oauth2.googleapis.com":
            assertion = parse_qs(request.content.decode())["assertion"][0]
            jwt.decode(assertion, keys[2], algorithms=["RS256"], audience="https://oauth2.googleapis.com/token")
            return httpx.Response(200, json={"access_token": "fixture", "expires_in": 3600})
        assert request.url.host == "fcm.googleapis.com" and request.headers["authorization"] == "Bearer fixture"
        msg = json.loads(request.content)["message"]
        assert msg.pop("token") == TOKEN and msg["data"] == {"kind": "agent-update"} and "private" not in str(msg)
        if len(calls) == 2:
            return httpx.Response(200, json={"name": "sent"})
        return httpx.Response(404, json={"error": {"details": [{"errorCode": "UNREGISTERED"}]}})

    adapter = provider(keys, send)
    for expected in ("sent", "invalid"):
        assert await adapter.deliver(destination(adapter, "fcm"), str(uuid4())) == expected
    assert len(calls) == 3
    await adapter.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,result", [(410, "invalid"), (429, "retry"), (503, "retry"), (413, "discard"),
                                           (None, "retry"), (0, "discard")])
async def test_batch_rechecks_destination_and_redacts_provider_failures(keys, status, result, caplog):
    job = {"id": str(uuid4()), "lease": str(uuid4())}
    calls = []

    def send(request):
        calls.append("provider")
        if status is None:
            raise httpx.ConnectError(TOKEN)
        return httpx.Response(status, json={"reason": TOKEN})

    adapter = provider(keys, send)

    class Queue:
        def command(self, name, **params):
            if name == "host_mobile_push_claim":
                return [job]
            assert params["p_lease"] == job["lease"]
            if name == "host_mobile_push_destination":
                calls.append("check")
                return None if status == 0 else destination(adapter)
            assert name == "host_mobile_push_finish"
            calls.append(params["p_result"])

    assert await dispatch_batch(Queue(), adapter) == 1
    assert calls == (["check", result] if status == 0 else ["check", "provider", result])
    assert TOKEN not in caplog.text
    await adapter.close()
