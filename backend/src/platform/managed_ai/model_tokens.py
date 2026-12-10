"""Short-lived model tokens: what a PuppyOne Host spends managed AI with.

A Host runs Agents for a computer with no person signed in, and it never
holds a person's credential. To use the computer owner's managed AI credit
it asks the Cloud for a model token, good for 15 minutes, and sends it to
``POST /ai/host/chat/completions``:

- the desktop asks for its own computer's Host, as the signed-in person
  (``POST /ai/model-tokens``);
- a cloud computer's Host asks itself, signed with its device key
  (``POST /hosts/devices/{device_id}/model-token``, in ``hosts``).

A token names the account it bills (``sub``) and, when a device asked, that
device (``dev``): a device's tokens stop the moment the device is removed.
``hosts`` answers whether a device is still active (:func:`admit_devices`);
until something answers, device tokens are refused.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import time
from collections.abc import Callable
from dataclasses import dataclass

from src.config import settings

PREFIX = "pmt1."
TTL_SECONDS = 15 * 60
SCOPE = "ai.completions"


class ModelTokenError(Exception):
    """Not a model token this Cloud issued, or no longer a valid one."""


@dataclass(frozen=True)
class ModelTokenClaims:
    owner: str
    device: str | None
    expires_at: int


_device_check: Callable[[str, str], bool] | None = None


def enabled() -> bool:
    return bool(_secret())


def admit_devices(check: Callable[[str, str], bool]) -> None:
    """Whether ``device`` is an active device of ``owner`` (registered by ``hosts``)."""
    global _device_check
    _device_check = check


def device_active(claims: ModelTokenClaims) -> bool:
    if claims.device is None:
        return True
    check = _device_check
    return bool(check is not None and check(claims.owner, claims.device))


def mint(owner: str, device: str | None = None, *, now: float | None = None) -> dict:
    secret = _secret()
    if not secret:
        raise ModelTokenError("Model tokens are not configured")
    expires_at = int(time.time() if now is None else now) + TTL_SECONDS
    claims = {"sub": owner, "scope": SCOPE, "exp": expires_at}
    if device is not None:
        claims["dev"] = device
    payload = _encode(json.dumps(claims, sort_keys=True, separators=(",", ":")).encode())
    return {"token": f"{PREFIX}{payload}.{_sign(secret, payload)}", "expires_at": expires_at}


def verify(token: str, *, now: float | None = None) -> ModelTokenClaims:
    secret = _secret()
    if not secret or not token.startswith(PREFIX):
        raise ModelTokenError("Not a model token")
    payload, separator, signature = token[len(PREFIX):].partition(".")
    if not separator or not hmac.compare_digest(signature, _sign(secret, payload)):
        raise ModelTokenError("Not a model token")
    try:
        claims = json.loads(_decode(payload))
        owner, scope, expires_at = claims["sub"], claims["scope"], int(claims["exp"])
        device = claims.get("dev")
    except (ValueError, KeyError, TypeError, binascii.Error) as exc:
        raise ModelTokenError("Not a model token") from exc
    if scope != SCOPE or not isinstance(owner, str) or not owner:
        raise ModelTokenError("Not a model token")
    if device is not None and (not isinstance(device, str) or not device):
        raise ModelTokenError("Not a model token")
    if int(time.time() if now is None else now) >= expires_at:
        raise ModelTokenError("The model token expired")
    return ModelTokenClaims(owner=owner, device=device, expires_at=expires_at)


def _secret() -> str:
    return (settings.MANAGED_AI_MODEL_TOKEN_SECRET or "").strip()


def _sign(secret: str, payload: str) -> str:
    digest = hmac.new(secret.encode(), f"{PREFIX}{payload}".encode(), hashlib.sha256).digest()
    return _encode(digest)


def _encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
