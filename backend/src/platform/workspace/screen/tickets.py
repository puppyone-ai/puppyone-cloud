"""HMAC-signed, single-use, minute-long screen tickets presented via WebSocket subprotocol."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time

from src.config import settings

AUDIENCE = "workspace-screen"
SUBPROTOCOL = "puppyone.screen.v1"
SIGNAL_SUBPROTOCOL = "puppyone.screen.signal.v1"
TICKET_PREFIX = "puppyone.screen.ticket."
TICKET_SECONDS = 60


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64d(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


class ScreenTickets:
    """HMAC tickets keyed apart from every other token signed with JWT_SECRET."""

    def __init__(self, secret: str | None = None, clock=time.time):
        secret = secret if secret is not None else settings.JWT_SECRET
        if not secret:
            raise RuntimeError("JWT_SECRET is required to sign screen tickets")
        self._key = hmac.new(secret.encode(), AUDIENCE.encode(), hashlib.sha256).digest()
        self._clock = clock
        self._used: dict[str, float] = {}

    def _sign(self, payload: str) -> str:
        return _b64e(hmac.new(self._key, payload.encode(), hashlib.sha256).digest())

    def issue(self, row: dict, *, user: str | None = None) -> tuple[str, int]:
        expires = int(self._clock()) + TICKET_SECONDS
        claims = {
            "aud": AUDIENCE,
            "sub": user or row["user_id"],
            "project": row["project_id"],
            "workbench": row["id"],
            "generation": row["generation"],
            "exp": expires,
            "nonce": secrets.token_urlsafe(16),
        }
        payload = _b64e(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
        return f"{payload}.{self._sign(payload)}", expires

    def redeem(self, token: str, project: str) -> dict:
        """Verify once. A replay, a forgery or another project's ticket fails alike."""
        try:
            payload, signature = token.split(".", 1)
            if not hmac.compare_digest(signature, self._sign(payload)):
                raise ValueError
            claims = json.loads(_b64d(payload))
        except (ValueError, TypeError, json.JSONDecodeError):
            raise PermissionError("screen_ticket_invalid") from None
        now = self._clock()
        self._used = {nonce: exp for nonce, exp in self._used.items() if exp > now}
        if (
            claims.get("aud") != AUDIENCE
            or claims.get("project") != project
            or not isinstance(claims.get("exp"), int)
            or claims["exp"] <= now
            or claims.get("nonce") in self._used
        ):
            raise PermissionError("screen_ticket_invalid")
        self._used[claims["nonce"]] = claims["exp"]
        return claims


def ticket_from_protocols(header: str) -> str | None:
    for raw in (header or "").split(","):
        value = raw.strip()
        if value.startswith(TICKET_PREFIX):
            return value[len(TICKET_PREFIX) :]
    return None
