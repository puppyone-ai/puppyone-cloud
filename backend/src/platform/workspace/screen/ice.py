"""Regional ICE/TURN ephemeral credential minting and Fly edge region routing.

Step 3 edge-routing plumbing:
- Resolves the optimal region for a Cloud Computer screen session (preferring the
  running sandbox's region, else mapping client geo/country to the closest Fly edge).
- Mints RFC 5389 / coturn REST ephemeral HMAC-SHA1 TURN credentials so static TURN
  secrets never leave the backend.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

from src.config import settings

# Sensible Asia/US/EU fallback map used when CLOUD_SCREEN_FLY_REGION_MAP is unset.
_DEFAULT_COUNTRY_TO_FLY_REGION: dict[str, str] = {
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


def choose_fly_region(
    *,
    country_code: str | None = None,
    preferred_region: str | None = None,
) -> str:
    """Pick the nearest Fly region for a new sandbox or regional TURN relay."""
    if preferred_region and preferred_region.strip():
        return preferred_region.strip().lower()
    if country_code and country_code.strip():
        code = country_code.strip().upper()
        custom = _parse_json_map(settings.CLOUD_SCREEN_FLY_REGION_MAP)
        mapped = custom.get(code) or custom.get(code.lower())
        if isinstance(mapped, str) and mapped.strip():
            return mapped.strip().lower()
        if code in _DEFAULT_COUNTRY_TO_FLY_REGION:
            return _DEFAULT_COUNTRY_TO_FLY_REGION[code]
    return (settings.CLOUD_AGENT_FLY_REGION or "sin").strip().lower()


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
    return choose_fly_region(country_code=client_country, preferred_region=client_region)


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
