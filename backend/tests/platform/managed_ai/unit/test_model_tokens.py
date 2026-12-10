"""Short-lived model tokens: what a PuppyOne Host spends managed AI with.

A Host has no person signed in and never holds a person's credential; the
Cloud gives it a token for the computer's owner, good for minutes, that
names who is billed and, when a device asked, that device.
"""

import base64
import json

import pytest

from src.config import settings
from src.platform.managed_ai import model_tokens
from src.platform.managed_ai.model_tokens import ModelTokenError

SECRET = "m" * 48
NOW = 1_800_000_000


@pytest.fixture(autouse=True)
def configured(monkeypatch):
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", SECRET)
    monkeypatch.setattr(model_tokens, "_device_check", None)


def test_a_token_names_its_owner_and_expires_in_fifteen_minutes():
    issued = model_tokens.mint("owner-1", now=NOW)
    assert issued["token"].startswith(model_tokens.PREFIX)
    assert issued["expires_at"] == NOW + model_tokens.TTL_SECONDS == NOW + 900
    claims = model_tokens.verify(issued["token"], now=NOW + 899)
    assert (claims.owner, claims.device, claims.expires_at) == ("owner-1", None, NOW + 900)


def test_an_expired_token_is_refused():
    token = model_tokens.mint("owner-1", now=NOW)["token"]
    with pytest.raises(ModelTokenError):
        model_tokens.verify(token, now=NOW + 900)


@pytest.mark.parametrize("change", ["claims", "signature", "prefix", "shape"])
def test_a_changed_token_is_refused(change):
    token = model_tokens.mint("owner-1", now=NOW)["token"]
    prefix, payload, signature = token[: len(model_tokens.PREFIX)], *token[len(model_tokens.PREFIX):].split(".")
    if change == "claims":
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        claims["sub"] = "someone-else"
        payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
        forged = f"{prefix}{payload}.{signature}"
    elif change == "signature":
        forged = f"{prefix}{payload}.{signature[:-2]}AA"
    elif change == "prefix":
        forged = f"pmt0.{payload}.{signature}"
    else:
        forged = f"{prefix}{payload}"
    with pytest.raises(ModelTokenError):
        model_tokens.verify(forged, now=NOW)


def test_a_token_from_another_secret_is_refused(monkeypatch):
    token = model_tokens.mint("owner-1", now=NOW)["token"]
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "n" * 48)
    with pytest.raises(ModelTokenError):
        model_tokens.verify(token, now=NOW)


def test_without_a_secret_there_are_no_tokens(monkeypatch):
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "")
    assert not model_tokens.enabled()
    with pytest.raises(ModelTokenError):
        model_tokens.mint("owner-1", now=NOW)


def test_a_device_token_spends_only_while_its_device_is_active(monkeypatch):
    token = model_tokens.mint("owner-1", device="device-1", now=NOW)["token"]
    claims = model_tokens.verify(token, now=NOW)
    assert claims.device == "device-1"
    # Nothing answers for devices: refused (fail closed).
    assert not model_tokens.device_active(claims)
    seen = []

    def check(owner, device):
        seen.append((owner, device))
        return device == "device-1"

    model_tokens.admit_devices(check)
    assert model_tokens.device_active(claims)
    assert seen == [("owner-1", "device-1")]
    revoked = model_tokens.verify(model_tokens.mint("owner-1", device="device-2", now=NOW)["token"], now=NOW)
    assert not model_tokens.device_active(revoked)
    # A person's token names no device: nothing to check.
    assert model_tokens.device_active(model_tokens.verify(model_tokens.mint("owner-1", now=NOW)["token"], now=NOW))


def test_the_secret_must_be_its_own(monkeypatch):
    from src.config import Settings

    with pytest.raises(ValueError, match="MANAGED_AI_MODEL_TOKEN_SECRET"):
        Settings(MANAGED_AI_MODEL_TOKEN_SECRET="short")
    with pytest.raises(ValueError, match="MANAGED_AI_MODEL_TOKEN_SECRET"):
        Settings(JWT_SECRET="j" * 48, MANAGED_AI_MODEL_TOKEN_SECRET="j" * 48)
