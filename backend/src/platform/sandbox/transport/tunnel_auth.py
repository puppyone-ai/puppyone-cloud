"""Short-lived signed per-computer credentials for reverse-tunnel Cloud Computers (D7).

Design invariants:
- Completely separate credential type from human JWTs and `/api/v1/hosts` device proofs:
  uses an explicit `p1ct1.` prefix, `"typ": "puppyone_computer_tunnel_v1"` claim, and a
  domain-separated HMAC-SHA256 signing key so it can NEVER authenticate against
  `/api/v1/hosts/*` or any user JWT route.
- Stateless signed token bound to `(workbench_id, generation)` with short TTL (default 5m)
  and in-tunnel renewal; requires zero new database tables or migrations.
- Live computer validation checks that the workbench still exists, is not deleted/retired,
  and still matches `generation`, plus an explicit revocation set for immediate fencing on
  deletion or generation change.
- Token strings are never logged.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from src.config import settings

TOKEN_PREFIX = "p1ct1."
TOKEN_TYPE = "puppyone_computer_tunnel_v1"
TOKEN_PURPOSE_BOOT = "boot"
TOKEN_PURPOSE_SESSION = "session"
TOKEN_PURPOSE_RECONNECT = "reconnect"
VALID_TOKEN_PURPOSES = frozenset(
    {TOKEN_PURPOSE_BOOT, TOKEN_PURPOSE_SESSION, TOKEN_PURPOSE_RECONNECT}
)
# Short-lived rotating credential used once the tunnel is connected (renewed in-tunnel).
DEFAULT_TOKEN_TTL_SECONDS = 300
# Single-use boot credential TTL: covers slow cold-start Windows VMs (image boot + clean
# Node/Git bootstrap + create-time layers) before the computer makes its first outbound
# dial-in. Immediately consumed and exchanged in `ready` for a 300s rotating `session`
# token plus a generation-scoped `reconnect` credential.
BOOT_TOKEN_TTL_SECONDS = 900
# Long-lived generation-bound identity credential ("who you are") kept only in client
# memory (or an Admin/SYSTEM-only file) so a running computer can reconnect after gateway
# or network outages exceeding the 300s session TTL. Every handshake still validates live
# against `cloud_workbenches` ("whether you may connect now"), so deletion, pause, retain,
# retire, or generation change immediately invalidates it.
RECONNECT_TOKEN_TTL_SECONDS = 365 * 24 * 3600
MIN_TOKEN_TTL_SECONDS = 1
MAX_TOKEN_TTL_SECONDS = 3600
MAX_RECONNECT_TOKEN_TTL_SECONDS = 365 * 24 * 3600
CLOCK_SKEW_SECONDS = 5

# Strict whitelist of `cloud_workbenches.state` values where a live computer may hold or
# open a reverse tunnel (N2). States such as `paused`, `retained`, `retired`, and
# `cleanup_pending` are always rejected.
ALLOWED_LIVE_WORKBENCH_STATES = frozenset(
    {
        "allocating",
        "resuming",
        "running",
        "pausing",
    }
)

# Process-local fences:
# - revoked workbenches (deleted computers): every generation rejected immediately.
# - revoked `(workbench_id, generation)` pairs: specific old generation rejected immediately.
# - consumed single-use boot token IDs (`jti -> expires_at`, pruned on expiry) (S4).
_REVOKED_WORKBENCHES: set[str] = set()
_REVOKED_GENERATIONS: set[tuple[str, str]] = set()
_CONSUMED_BOOT_TOKENS: dict[str, int] = {}


class TunnelCredentialError(PermissionError):
    """Raised when a Cloud Computer tunnel credential is invalid, expired, or revoked."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ComputerTunnelClaims:
    workbench_id: str
    generation: str
    issued_at: int
    expires_at: int
    token_id: str
    purpose: str = TOKEN_PURPOSE_SESSION


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    padding = "=" * ((4 - len(encoded) % 4) % 4)
    return base64.urlsafe_b64decode((encoded + padding).encode("ascii"))


def _signing_key(secret_override: str | None = None) -> bytes:
    raw_secret = (
        secret_override
        or settings.HOST_GATEWAY_INTERNAL_SECRET
        or settings.INTERNAL_API_SECRET
        or settings.JWT_SECRET
    )
    if not isinstance(raw_secret, str) or not raw_secret.strip():
        raise RuntimeError(
            "Computer tunnel signing secret is not configured "
            "(set HOST_GATEWAY_INTERNAL_SECRET, INTERNAL_API_SECRET, or JWT_SECRET)"
        )
    # Domain-separate from JWT_SECRET and internal secrets so a tunnel token can
    # never verify under any other verifier (nor can a user JWT verify here).
    return hmac.new(
        raw_secret.encode("utf-8"),
        b"puppyone:computer_tunnel_token:v1",
        hashlib.sha256,
    ).digest()


def computer_tunnel_connect_url() -> str:
    """Resolve the WebSocket URL Cloud Computers dial for reverse-tunnel connections."""
    raw = (settings.HOST_GATEWAY_PUBLIC_URL or settings.PUBLIC_URL or "").strip().rstrip("/")
    if not raw:
        raise ValueError(
            "Reverse-tunnel connect URL is not configured "
            "(set HOST_GATEWAY_PUBLIC_URL or PUBLIC_URL)"
        )
    if raw.startswith("https://"):
        ws_base = "wss://" + raw[len("https://") :]
    elif raw.startswith("http://"):
        ws_base = "ws://" + raw[len("http://") :]
    elif raw.startswith(("wss://", "ws://")):
        ws_base = raw
    else:
        raise ValueError("Reverse-tunnel connect URL must use http(s):// or ws(s)://")
    if ws_base.endswith("/api/v1/computers/tunnel/connect"):
        return ws_base
    return f"{ws_base}/api/v1/computers/tunnel/connect"


def _normalize_uuid(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise TunnelCredentialError("invalid_token", f"Invalid {label}")
    try:
        return str(UUID(value))
    except ValueError as exc:
        raise TunnelCredentialError("invalid_token", f"Invalid {label}") from exc


def issue_computer_tunnel_token(
    workbench_id: str,
    generation: str,
    *,
    ttl_seconds: int = DEFAULT_TOKEN_TTL_SECONDS,
    purpose: str = TOKEN_PURPOSE_SESSION,
    now: float | None = None,
    secret: str | None = None,
) -> tuple[str, ComputerTunnelClaims]:
    """Mint a short-lived HMAC-signed reverse-tunnel credential bound to `(workbench_id, generation)`."""
    if purpose not in VALID_TOKEN_PURPOSES:
        raise ValueError(f"Unsupported tunnel credential purpose: {purpose!r}")
    wid = _normalize_uuid(workbench_id, "workbench_id")
    gen = _normalize_uuid(generation, "generation")
    max_ttl = (
        MAX_RECONNECT_TOKEN_TTL_SECONDS
        if purpose == TOKEN_PURPOSE_RECONNECT
        else MAX_TOKEN_TTL_SECONDS
    )
    ttl = max(MIN_TOKEN_TTL_SECONDS, min(max_ttl, int(ttl_seconds)))
    iat = int(time.time() if now is None else now)
    exp = iat + ttl
    jti = secrets.token_hex(16)
    payload = {
        "typ": TOKEN_TYPE,
        "pur": purpose,
        "wid": wid,
        "gen": gen,
        "iat": iat,
        "exp": exp,
        "jti": jti,
    }
    encoded = _b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    sig = hmac.new(_signing_key(secret), encoded.encode("ascii"), hashlib.sha256).digest()
    token = f"{TOKEN_PREFIX}{encoded}.{_b64url_encode(sig)}"
    claims = ComputerTunnelClaims(
        workbench_id=wid,
        generation=gen,
        issued_at=iat,
        expires_at=exp,
        token_id=jti,
        purpose=purpose,
    )
    return token, claims


def _try_normalize_uuid(value: Any) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


def revoke_computer_credentials(workbench_id: str, generation: str | None = None) -> None:
    """Immediately fence a deleted computer or superseded generation."""
    wid = _try_normalize_uuid(workbench_id)
    if wid is None:
        return
    if generation is None:
        _REVOKED_WORKBENCHES.add(wid)
    else:
        gen = _try_normalize_uuid(generation)
        if gen is not None:
            _REVOKED_GENERATIONS.add((wid, gen))


def clear_revoked_credentials() -> None:
    """Test helper: clear process-local revocation and single-use boot fences."""
    _REVOKED_WORKBENCHES.clear()
    _REVOKED_GENERATIONS.clear()
    _CONSUMED_BOOT_TOKENS.clear()


def _prune_consumed_boot_tokens(current: float) -> None:
    cutoff = current - CLOCK_SKEW_SECONDS
    expired = [jti for jti, exp in _CONSUMED_BOOT_TOKENS.items() if exp < cutoff]
    for jti in expired:
        _CONSUMED_BOOT_TOKENS.pop(jti, None)


def is_boot_token_consumed(token_id: str, *, now: float | None = None) -> bool:
    current = time.time() if now is None else float(now)
    _prune_consumed_boot_tokens(current)
    return token_id in _CONSUMED_BOOT_TOKENS


def consume_boot_token(claims: ComputerTunnelClaims, *, now: float | None = None) -> bool:
    """Mark a single-use `boot` token consumed; returns False if already redeemed (S4)."""
    if claims.purpose != TOKEN_PURPOSE_BOOT:
        return True
    current = time.time() if now is None else float(now)
    _prune_consumed_boot_tokens(current)
    if claims.token_id in _CONSUMED_BOOT_TOKENS:
        return False
    _CONSUMED_BOOT_TOKENS[claims.token_id] = claims.expires_at
    return True


def is_credential_revoked(workbench_id: str, generation: str) -> bool:
    return (
        workbench_id in _REVOKED_WORKBENCHES or (workbench_id, generation) in _REVOKED_GENERATIONS
    )


ComputerValidator = Callable[[str, str], bool]


def verify_computer_tunnel_token(
    token: str | None,
    *,
    now: float | None = None,
    secret: str | None = None,
    validator: ComputerValidator | None = None,
) -> ComputerTunnelClaims:
    """Verify signature, type, expiry, revocation, and optional live `(workbench_id, generation)` state."""
    if not isinstance(token, str) or not token.startswith(TOKEN_PREFIX):
        raise TunnelCredentialError("invalid_token", "Malformed computer tunnel credential")
    body = token[len(TOKEN_PREFIX) :]
    if "." not in body:
        raise TunnelCredentialError("invalid_token", "Malformed computer tunnel credential")
    encoded, sig_b64 = body.split(".", 1)
    if not encoded or not sig_b64 or "." in sig_b64:
        raise TunnelCredentialError("invalid_token", "Malformed computer tunnel credential")

    expected_sig = _b64url_encode(
        hmac.new(_signing_key(secret), encoded.encode("ascii"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig_b64, expected_sig):
        raise TunnelCredentialError("invalid_signature", "Invalid computer tunnel signature")

    try:
        payload = json.loads(_b64url_decode(encoded).decode("utf-8"))
    except Exception as exc:
        raise TunnelCredentialError("invalid_token", "Unparseable computer tunnel payload") from exc

    if not isinstance(payload, dict) or payload.get("typ") != TOKEN_TYPE:
        raise TunnelCredentialError("invalid_type", "Unexpected credential type")
    purpose = payload.get("pur", TOKEN_PURPOSE_SESSION)
    if not isinstance(purpose, str) or purpose not in VALID_TOKEN_PURPOSES:
        raise TunnelCredentialError("invalid_type", "Unexpected credential purpose")

    wid = _normalize_uuid(payload.get("wid"), "workbench_id")
    gen = _normalize_uuid(payload.get("gen"), "generation")
    iat = payload.get("iat")
    exp = payload.get("exp")
    jti = payload.get("jti")
    if (
        isinstance(iat, bool)
        or not isinstance(iat, int)
        or isinstance(exp, bool)
        or not isinstance(exp, int)
        or not isinstance(jti, str)
        or not jti
    ):
        raise TunnelCredentialError("invalid_token", "Invalid computer tunnel timestamps")

    current = time.time() if now is None else float(now)
    if current > exp + CLOCK_SKEW_SECONDS:
        raise TunnelCredentialError("token_expired", "Computer tunnel credential expired")
    if iat > current + CLOCK_SKEW_SECONDS:
        raise TunnelCredentialError("invalid_token", "Computer tunnel credential not yet valid")

    if is_credential_revoked(wid, gen):
        raise TunnelCredentialError("computer_revoked", "Computer tunnel credential revoked")

    if purpose == TOKEN_PURPOSE_BOOT and is_boot_token_consumed(jti, now=current):
        raise TunnelCredentialError(
            "boot_token_used", "Single-use boot tunnel credential has already been redeemed"
        )

    if validator is not None:
        try:
            active = bool(validator(wid, gen))
        except Exception as exc:
            raise TunnelCredentialError(
                "computer_unavailable", "Computer validation failed"
            ) from exc
        if not active:
            raise TunnelCredentialError(
                "computer_revoked",
                "Computer was deleted or its generation changed",
            )

    return ComputerTunnelClaims(
        workbench_id=wid,
        generation=gen,
        issued_at=iat,
        expires_at=exp,
        token_id=jti,
        purpose=purpose,
    )


def default_workbench_validator(workbench_id: str, generation: str) -> bool:
    """Verify `(workbench_id, generation)` is active in existing `cloud_workbenches` (no new table)."""
    from src.infra.supabase.dependencies import get_supabase_client

    client = get_supabase_client()
    response = (
        client.table("cloud_workbenches")
        .select("id, generation, state, owner_deleted_at")
        .eq("id", workbench_id)
        .limit(1)
        .execute()
    )
    rows = response.data or []
    if not rows:
        return False
    row = rows[0]
    if row.get("owner_deleted_at") is not None:
        return False
    if str(row.get("generation") or "") != generation:
        return False
    return str(row.get("state") or "") in ALLOWED_LIVE_WORKBENCH_STATES
