"""TURN credential transports shared by personal and cloud screen sessions."""

from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import logging
import re
import time

import httpx

from src.config import settings

logger = logging.getLogger(__name__)

_CF_TURN_API_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys"
_CF_TURN_KEY_RE = re.compile(r"^[a-zA-Z0-9_-]{8,128}$")
_CF_TURN_CACHE: dict[tuple[str, bytes, int], tuple[float, list[dict]]] = {}


def mint_turn_credentials(
    user_id: str,
    secret: str,
    *,
    ttl_seconds: int | None = None,
    clock=time.time,
) -> tuple[str, str]:
    """Mint RFC 5389 / coturn REST ephemeral TURN `(username, credential)` via HMAC-SHA1."""
    ttl = ttl_seconds if ttl_seconds is not None else settings.CLOUD_SCREEN_TURN_TTL_SECONDS
    expiry = int(clock()) + max(60, int(ttl))
    safe_user = (
        "".join(ch for ch in (user_id or "viewer") if ch.isalnum() or ch in "-_")[:64] or "viewer"
    )
    username = f"{expiry}:{safe_user}"
    digest = hmac.new(secret.encode("utf-8"), username.encode("utf-8"), hashlib.sha1).digest()
    credential = base64.b64encode(digest).decode("ascii")
    return username, credential


def _normalize_ice_servers(raw: object) -> list[dict]:
    """Validate and normalize an `iceServers` array into `{urls, [username, credential]}`."""
    if not isinstance(raw, list):
        return []
    normalized: list[dict] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        raw_urls = entry.get("urls")
        if isinstance(raw_urls, str) and raw_urls.strip():
            urls = [raw_urls.strip()]
        elif isinstance(raw_urls, list):
            urls = [str(u).strip() for u in raw_urls if isinstance(u, str) and u.strip()]
        else:
            continue
        if not urls:
            continue
        item: dict = {"urls": urls}
        username = entry.get("username")
        credential = entry.get("credential")
        if isinstance(username, str) and username:
            item["username"] = username
        if isinstance(credential, str) and credential:
            item["credential"] = credential
        normalized.append(item)
    return normalized


def clear_cloudflare_turn_cache() -> None:
    """Clear the in-process Cloudflare TURN credential cache (useful in tests)."""
    _CF_TURN_CACHE.clear()


async def fetch_cloudflare_ice_servers(
    key_id: str,
    api_token: str,
    *,
    ttl_seconds: int | None = None,
    clock=time.time,
    http_client: httpx.AsyncClient | None = None,
) -> list[dict]:
    """Fetch ephemeral ICE/TURN servers from Cloudflare Realtime TURN API with TTL caching."""
    clean_key = (key_id or "").strip()
    clean_token = (api_token or "").strip()
    if not clean_key or not clean_token or not _CF_TURN_KEY_RE.match(clean_key):
        return []

    ttl = max(
        60,
        min(
            86400,
            int(ttl_seconds if ttl_seconds is not None else settings.CLOUD_SCREEN_TURN_TTL_SECONDS),
        ),
    )
    cache_key = (clean_key, hashlib.sha256(clean_token.encode()).digest(), ttl)
    now = float(clock())
    cached = _CF_TURN_CACHE.get(cache_key)
    if cached is not None and cached[0] > now:
        return copy.deepcopy(cached[1])

    url = f"{_CF_TURN_API_BASE}/{clean_key}/credentials/generate-ice-servers"
    headers = {
        "Authorization": f"Bearer {clean_token}",
        "Content-Type": "application/json",
    }
    try:
        if http_client is not None:
            response = await http_client.post(url, headers=headers, json={"ttl": ttl}, timeout=3.0)
        else:
            async with httpx.AsyncClient(timeout=3.0) as client:
                response = await client.post(url, headers=headers, json={"ttl": ttl})
        response.raise_for_status()
        payload = response.json()
    except Exception as exc:
        logger.warning("cloudflare_turn_mint_failed", extra={"reason": type(exc).__name__})
        return []

    servers = _normalize_ice_servers(
        payload.get("iceServers") if isinstance(payload, dict) else None
    )
    if servers:
        # Cache for half the credential TTL (max 30 min) so viewer & sandbox share fresh creds
        # without an extra roundtrip while staying well before expiry.
        cache_ttl = max(30, min(ttl // 2, 1800))
        _CF_TURN_CACHE[cache_key] = (now + cache_ttl, copy.deepcopy(servers))
    return servers
