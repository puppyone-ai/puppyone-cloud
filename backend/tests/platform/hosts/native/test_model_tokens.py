"""Native PostgreSQL 17 + PostgREST tests: a cloud computer's Host gets its own model token.

No person is signed in on a cloud computer. Its Host signs the request with
its device key (scope ``model-token``) and names its owner; the Cloud gives
it a 15-minute token that bills the owner and names the device, so the
token stops the moment the computer is removed.
"""

import base64
import time
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.hosts.connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    caller_request_message,
)
from src.platform.hosts.device_requests import OWNER_HEADER, signed_target
from src.platform.hosts import model_token
from src.platform.hosts.model_token import MODEL_TOKEN_SCOPE
from src.platform.managed_ai import model_tokens
from tests.platform.hosts.native.support import register_device as _register
from tests.platform.hosts.native.support import users


@pytest.fixture(autouse=True)
def configured(monkeypatch, repository):
    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", True)
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "k" * 48)
    # Completions ask this database whether a token's device is still active.
    monkeypatch.setattr(model_token, "get_repository", lambda: repository)
    model_tokens.admit_devices(model_token.device_active)


def ask(client, owner, device, key, *, scope=MODEL_TOKEN_SCOPE, signer=None, timestamp=None):
    path = f"/api/v1/hosts/devices/{device}/model-token"
    ts = int(time.time() if timestamp is None else timestamp)
    signature = key.sign(caller_request_message(
        signer or owner, device, scope, signed_target("POST", path, b""), ts))
    return client.post(path, headers={
        CALLER_DEVICE_HEADER: str(device),
        CALLER_TIMESTAMP_HEADER: str(ts),
        CALLER_SIGNATURE_HEADER: base64.b64encode(signature).decode(),
        OWNER_HEADER: signer or owner,
    })


def test_a_cloud_computer_gets_a_token_for_its_owner_and_itself(api, database):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)

    issued = ask(client, owner, device, key)
    assert issued.status_code == 200, issued.text
    assert issued.headers["cache-control"] == "no-store"
    claims = model_tokens.verify(issued.json()["token"])
    assert (claims.owner, claims.device) == (owner, device)
    # The Cloud answers for the device while it is active.
    assert model_tokens.device_active(claims)


def test_a_removed_computers_tokens_stop(api, database):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    claims = model_tokens.verify(ask(client, owner, device, key).json()["token"])

    actor["id"] = owner
    assert client.delete(f"/api/v1/hosts/devices/{device}").json() == {"revoked": True}
    actor["id"] = None
    assert not model_tokens.device_active(claims)
    assert ask(client, owner, device, key).status_code in {401, 403}


def test_only_the_computer_itself_gets_its_token(api, database):
    client, actor = api
    owner, stranger = str(uuid4()), str(uuid4())
    users(database, owner, stranger)
    device, key = _register(client, actor, owner)
    other, other_key = _register(client, actor, stranger, name="Someone else's computer")

    # Signed for another purpose (its chat records) is not a token request.
    assert ask(client, owner, device, key, scope="chat-records").status_code == 401
    # Another computer's key, or claiming another owner, is refused.
    assert ask(client, owner, device, other_key).status_code == 401
    assert ask(client, owner, device, key, signer=stranger).status_code in {401, 403}
    # A stale signature is refused.
    assert ask(client, owner, device, key, timestamp=time.time() - 3600).status_code == 401
    assert ask(client, stranger, other, other_key).status_code == 200


def test_without_model_tokens_there_is_no_route(api, database, monkeypatch):
    client, actor = api
    owner = str(uuid4())
    users(database, owner)
    device, key = _register(client, actor, owner)
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "")
    assert ask(client, owner, device, key).status_code == 404
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "k" * 48)
    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", False)
    assert ask(client, owner, device, key).status_code == 404
