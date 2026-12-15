"""Opt-in installation registration. Never send a provider token back to a client."""

from __future__ import annotations

import hashlib
import re
import time
from typing import Literal
from uuid import UUID

from cryptography.exceptions import InvalidSignature
from cryptography.fernet import Fernet, MultiFernet
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool

from .repository import HostRepository


class MobilePushRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    platform: Literal["apns", "apns-sandbox", "fcm"]
    token: SecretStr = Field(min_length=32, max_length=4096)
    approvals: StrictBool
    finished: StrictBool
    installation: str = Field(pattern=r"^[a-f0-9]{64}$")
    revision: int = Field(strict=True, gt=0, le=2**63 - 1)
    signature: str = Field(pattern=r"^[a-f0-9]{128}$", repr=False)
    activity: str = Field(default="", pattern=r"^[A-Za-z0-9._:-]{0,128}$")
    device_id: UUID | None = None
    session_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9._:-]{1,200}$")

    def verify(self, owner: str) -> str:
        token = self.token.get_secret_value()
        if self.platform == "fcm":
            valid_token = re.fullmatch(r"[A-Za-z0-9_:.-]+", token)
        else:
            valid_token = re.fullmatch(r"(?:[0-9a-f]{2}){16,256}", token)
        if (not valid_token or bool(self.activity) != (self.device_id is not None)
                or bool(self.activity) != (self.session_id is not None) or (self.activity and self.platform == "fcm")):
            raise HTTPException(422, {"code": "invalid_push_destination"})
        # A bounded validity window permits expiry of opt-out tombstones. The
        # installation counter is persisted across account changes and launches.
        if abs(time.time_ns() // 1000 - self.revision) > 600_000_000:
            raise HTTPException(409, {"code": "stale_push_update"})
        digest = hashlib.sha256(token.encode()).hexdigest()
        message = "\n".join(("puppyone-mobile-push-v1", owner, self.platform, digest, str(self.revision),
                              str(int(self.approvals)), str(int(self.finished)), self.activity,
                              str(self.device_id or ""), self.session_id or ""))
        try:
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(self.installation))
            key.verify(bytes.fromhex(self.signature), message.encode())
        except (InvalidSignature, ValueError):
            raise HTTPException(403, {"code": "invalid_installation_proof"}) from None
        return digest


def keyring(settings) -> MultiFernet:
    return MultiFernet([Fernet(value.strip().encode()) for value in settings.MOBILE_PUSH_KEYS.split(",") if value.strip()])


def platforms(settings) -> set[str]:
    supported = set()
    if settings.MOBILE_PUSH_FCM_CREDENTIALS_FILE:
        supported.add("fcm")
    if settings.MOBILE_PUSH_APNS_KEY_FILE and settings.MOBILE_PUSH_APNS_TEAM_ID and settings.MOBILE_PUSH_APNS_KEY_ID:
        supported.add("apns-sandbox" if settings.MOBILE_PUSH_APNS_SANDBOX else "apns")
    return supported


def register_push(repository: HostRepository, owner: str, login: str | None, body: MobilePushRegistration, settings) -> None:
    if not settings.MOBILE_PUSH_ENABLED:
        raise HTTPException(404, "Not found")
    try:
        login_id = str(UUID(str(login)))
    except ValueError:
        raise HTTPException(403, {"code": "session_required"}) from None
    digest = body.verify(str(owner))
    enabled = body.approvals or body.finished
    if enabled and body.platform not in platforms(settings):
        raise HTTPException(503, {"code": "push_platform_unavailable"})
    update = body.model_dump(mode="json", exclude={"token", "signature"})
    try:
        if enabled:
            update["token_hash"] = digest
            update["sealed_token"] = keyring(settings).encrypt(body.token.get_secret_value().encode()).decode()
        accepted = repository.command("host_mobile_push_register", p_owner=str(owner), p_login=login_id, p_update=update)
    except Exception as exc:
        code = getattr(exc, "code", None)
        status = {"42501": 403, "22023": 429, "23505": 409}.get(code, 503)
        raise HTTPException(status, {"code": "push_registration_failed"}) from None
    if accepted is not True:
        raise HTTPException(409, {"code": "stale_push_update"})
