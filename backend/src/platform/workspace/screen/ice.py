"""Regional ICE/TURN ephemeral credential minting and TURN edge region routing.

Step 3 edge-routing plumbing:
- Resolves the optimal region for a Cloud Computer screen session (preferring the
  running sandbox's region, else mapping client geo/country to the closest TURN edge).
- Mints RFC 5389 / coturn REST ephemeral HMAC-SHA1 TURN credentials so static TURN
  secrets never leave the backend.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import json
import logging
import re
import time

import httpx

from src.config import settings

logger = logging.getLogger(__name__)

_CF_TURN_API_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys"
_CF_TURN_KEY_RE = re.compile(r"^[a-zA-Z0-9_-]{8,128}$")
_CF_TURN_CACHE: dict[tuple[str, int], tuple[float, list[dict]]] = {}

# Sensible Asia/US/EU fallback map used when CLOUD_SCREEN_REGION_MAP is unset.
_DEFAULT_COUNTRY_TO_SCREEN_REGION: dict[str, str] = {
    "CN": "hkg",
    "HK": "hkg",
    "MO": "hkg",
    "TW": "hkg",
    "JP": "nrt",
    "KR": "nrt",
    "SG": "sin",
    "MY": "sin",
    "ID": "sin",
    "TH": "sin",
    "VN": "sin",
    "AU": "syd",
    "NZ": "syd",
    "IN": "bom",
    "US": "sjc",
    "CA": "sjc",
    "GB": "lhr",
    "DE": "fra",
    "FR": "cdg",
    "NL": "ams",
}


def _parse_csv(raw: str) -> list[str]:
    return [item.strip() for item in (raw or "").split(",") if item.strip()]


def _parse_json_map(raw: str) -> dict:
    if not (raw or "").strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def choose_screen_region(
    *,
    country_code: str | None = None,
    preferred_region: str | None = None,
) -> str:
    """Pick the nearest relay region for a new sandbox or regional TURN relay."""
    if preferred_region and preferred_region.strip():
        return preferred_region.strip().lower()
    if country_code and country_code.strip():
        code = country_code.strip().upper()
        custom = _parse_json_map(settings.CLOUD_SCREEN_REGION_MAP)
        mapped = custom.get(code) or custom.get(code.lower())
        if isinstance(mapped, str) and mapped.strip():
            return mapped.strip().lower()
        if code in _DEFAULT_COUNTRY_TO_SCREEN_REGION:
            return _DEFAULT_COUNTRY_TO_SCREEN_REGION[code]
    return (settings.CLOUD_SCREEN_DEFAULT_REGION or "sin").strip().lower()


def resolve_region(
    row: dict,
    *,
    client_country: str | None = None,
    client_region: str | None = None,
) -> str:
    """Resolve the active screen region: running machine region wins over client hint."""
    binding = row.get("binding") or {}
    resource = row.get("resource") or {}
    for candidate in (binding.get("region"), resource.get("region")):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip().lower()
    return choose_screen_region(country_code=client_country, preferred_region=client_region)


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
    safe_user = "".join(ch for ch in (user_id or "viewer") if ch.isalnum() or ch in "-_")[:64] or "viewer"
    username = f"{expiry}:{safe_user}"
    digest = hmac.new(secret.encode("utf-8"), username.encode("utf-8"), hashlib.sha1).digest()
    credential = base64.b64encode(digest).decode("ascii")
    return username, credential


def _regional_turn_urls(region: str | None) -> list[str]:
    regional = _parse_json_map(settings.CLOUD_SCREEN_TURN_REGIONAL_URLS)
    if region:
        entry = regional.get(region.lower())
        if isinstance(entry, str) and entry.strip():
            return _parse_csv(entry)
        if isinstance(entry, list):
            urls = [str(u).strip() for u in entry if str(u).strip()]
            if urls:
                return urls
    return _parse_csv(settings.CLOUD_SCREEN_TURN_URLS)


def build_ice_servers(
    *,
    user_id: str,
    region: str | None = None,
    clock=time.time,
) -> list[dict]:
    """Build WebRTC `iceServers` entries with STUN + optional regional ephemeral TURN."""
    servers: list[dict] = []
    stun_urls = _parse_csv(settings.CLOUD_SCREEN_STUN_URLS)
    if stun_urls:
        servers.append({"urls": stun_urls})

    turn_urls = _regional_turn_urls(region)
    secret = (settings.CLOUD_SCREEN_TURN_SECRET or "").strip()
    if turn_urls and secret:
        username, credential = mint_turn_credentials(user_id, secret, clock=clock)
        servers.append(
            {
                "urls": turn_urls,
                "username": username,
                "credential": credential,
            }
        )
    elif turn_urls:
        servers.append({"urls": turn_urls})

    return servers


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

    ttl = max(60, min(86400, int(ttl_seconds if ttl_seconds is not None else settings.CLOUD_SCREEN_TURN_TTL_SECONDS)))
    cache_key = (clean_key, ttl)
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

    servers = _normalize_ice_servers(payload.get("iceServers") if isinstance(payload, dict) else None)
    if servers:
        # Cache for half the credential TTL (max 30 min) so viewer & sandbox share fresh creds
        # without an extra roundtrip while staying well before expiry.
        cache_ttl = max(30, min(ttl // 2, 1800))
        _CF_TURN_CACHE[cache_key] = (now + cache_ttl, copy.deepcopy(servers))
    return servers


async def resolve_ice_servers(
    *,
    user_id: str,
    region: str | None = None,
    clock=time.time,
    http_client: httpx.AsyncClient | None = None,
) -> list[dict]:
    """Resolve active ICE servers: Cloudflare Realtime TURN (if configured) else STUN/coturn."""
    cf_key = (settings.CLOUD_SCREEN_CF_TURN_KEY_ID or "").strip()
    cf_token = (settings.CLOUD_SCREEN_CF_TURN_API_TOKEN or "").strip()
    if cf_key and cf_token:
        cf_servers = await fetch_cloudflare_ice_servers(
            cf_key,
            cf_token,
            clock=clock,
            http_client=http_client,
        )
        if cf_servers:
            # Append any configured self-hosted TURN fallback servers after Cloudflare.
            static_turn = _regional_turn_urls(region)
            if static_turn:
                secret = (settings.CLOUD_SCREEN_TURN_SECRET or "").strip()
                if secret:
                    username, credential = mint_turn_credentials(user_id, secret, clock=clock)
                    cf_servers.append(
                        {"urls": static_turn, "username": username, "credential": credential}
                    )
                else:
                    cf_servers.append({"urls": static_turn})
            return cf_servers
    return build_ice_servers(user_id=user_id, region=region, clock=clock)
