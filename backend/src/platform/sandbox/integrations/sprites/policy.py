"""Role-based Sprites egress NetworkPolicy profiles (shared by v1 and v2).

Sprites 2 cold-restarts a Sprite when adding its first rules or removing all
rules. Always create Sprites 2 instances with ``start: false``, apply the
initial policy here, and only then invoke ``POST /start``.

Sprites 1 single-host workspaces run Files, Agent Chat, BYO CLIs, and on-demand
Desktop inside one Sprite, so ``select_policy_profile(..., api_version="v1")``
uses ``open``/``standard`` instead of ``host`` (deny-all) and temporarily
switches to ``install`` during package installation when needed.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any
from urllib.parse import urlparse

from src.config import settings

POLICY_HOST = "host"
POLICY_STANDARD = "standard"
POLICY_OPEN = "open"
POLICY_INSTALL = "install"

INSTALL_DOMAINS = (
    "archive.ubuntu.com",
    "security.ubuntu.com",
    "*.ubuntu.com",
    "deb.debian.org",
    "security.debian.org",
    "dl.google.com",
)


def _extract_host(url_or_host: str) -> str | None:
    raw = (url_or_host or "").strip()
    if not raw:
        return None
    if "://" in raw:
        parsed = urlparse(raw)
        return parsed.hostname
    if ":" in raw and not raw.startswith("["):
        return raw.split(":", 1)[0].strip() or None
    return raw


def _extra_standard_domains() -> list[str]:
    domains: list[str] = []
    for raw in (
        settings.CLOUD_SCREEN_TURN_URLS,
        settings.CLOUD_SCREEN_STUN_URLS,
    ):
        for entry in (raw or "").split(","):
            host = _extract_host(
                entry.strip().removeprefix("turn:").removeprefix("turns:").removeprefix("stun:")
            )
            if host and host not in domains:
                domains.append(host)
    return domains


def select_policy_profile(host: Any, *, api_version: str = "v2") -> str:
    """Choose ``host``, ``standard``, or ``open`` for one workbench host."""
    kind = str(getattr(host, "workbench_kind", "project_host") or "project_host").lower()
    combined = (getattr(host, "workspace_mount_env", None) or {}).get("PUPPYONE_COMPUTER_ROLE") == "combined"
    if kind == "project_host" and api_version != "v1" and not combined:
        return POLICY_HOST
    if getattr(host, "internet_access", False) is True:
        return POLICY_OPEN
    if getattr(host, "allow_shared_network_internet", False) is True or api_version == "v1":
        default_profile = (
            (settings.CLOUD_AGENT_SPRITES_EGRESS_DEFAULT or POLICY_OPEN).strip().lower()
        )
        return POLICY_STANDARD if default_profile == POLICY_STANDARD else POLICY_OPEN
    default_profile = (settings.CLOUD_AGENT_SPRITES_EGRESS_DEFAULT or POLICY_OPEN).strip().lower()
    return POLICY_OPEN if default_profile == POLICY_OPEN else POLICY_STANDARD


def task_internet_mode(policy_profile: str) -> str:
    """Corresponding VM-local ``PUPPYONE_TASK_INTERNET`` mode for ``sprites-init.mjs``."""
    return (
        "open" if policy_profile in {POLICY_OPEN, POLICY_STANDARD, POLICY_INSTALL} else "restricted"
    )


def rules_for_profile(policy_profile: str) -> list[dict[str, Any]] | None:
    """Return Sprites NetworkPolicy rules, or ``None`` for unrestricted public internet."""
    if policy_profile == POLICY_HOST:
        return [{"domain": "*", "action": "deny"}]
    if policy_profile == POLICY_STANDARD:
        rules: list[dict[str, Any]] = [{"include": "defaults"}]
        for domain in _extra_standard_domains():
            rules.append({"domain": domain, "action": "allow"})
        return rules
    if policy_profile == POLICY_INSTALL:
        rules = [{"include": "defaults"}]
        for domain in (*INSTALL_DOMAINS, *_extra_standard_domains()):
            rules.append({"domain": domain, "action": "allow"})
        return rules
    if policy_profile == POLICY_OPEN:
        return None
    raise ValueError(f"Unsupported Sprites egress policy profile: {policy_profile}")


def rules_for_install_domains(domains: Iterable[str]) -> list[dict[str, Any]]:
    """Build temporary install egress rules from layer-declared ``network`` domains."""
    rules: list[dict[str, Any]] = [{"include": "defaults"}]
    seen: set[str] = set()
    for domain in (*domains, *_extra_standard_domains()):
        cleaned = (domain or "").strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            rules.append({"domain": cleaned, "action": "allow"})
    return rules


async def apply_initial_policy(api: Any, sprite_name: str, policy_profile: str) -> None:
    """Apply initial NetworkPolicy on a newly created Sprite."""
    rules = rules_for_profile(policy_profile)
    if rules is not None:
        await api.set_network_policy(sprite_name, rules)


async def update_policy(api: Any, sprite_name: str, policy_profile: str) -> None:
    """Switch NetworkPolicy profile on an existing Sprite."""
    rules = rules_for_profile(policy_profile)
    if rules is None:
        await api.delete_network_policy(sprite_name)
    else:
        await api.set_network_policy(sprite_name, rules)
