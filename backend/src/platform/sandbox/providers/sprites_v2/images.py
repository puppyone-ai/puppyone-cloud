"""Digest-pinned Sprites 2 OCI configuration."""

from __future__ import annotations

import base64
from typing import Any

from src.config import settings

DEFAULT_DISK_GB = 100
DEFAULT_IDLE_TIMEOUT_MS = 30_000


def validate_image_auth(raw_auth: str | None) -> str | None:
    """Validate optional base64-encoded ``USER:TOKEN`` registry credential."""
    cleaned = (raw_auth or "").strip()
    if not cleaned:
        return None
    try:
        decoded = base64.b64decode(cleaned.encode("ascii"), validate=True).decode("utf-8")
    except Exception as exc:
        raise ValueError("CLOUD_AGENT_SPRITES_IMAGE_AUTH must be valid base64 USER:TOKEN") from exc
    if ":" not in decoded:
        raise ValueError("CLOUD_AGENT_SPRITES_IMAGE_AUTH must encode USER:TOKEN")
    return cleaned


def guest_sizing(
    workbench_kind: str | None,
    machine_guest: dict[str, Any] | None = None,
    *,
    combined: bool = False,
) -> tuple[int, float]:
    """Select ``(max_cpus, max_ram_gb)`` per workspace role.

    Sprites 2 bills RAM by actual consumption (up to 16 GB ceiling), so giving
    Personal Agent Sprites 4 GB headroom for Chromium + XFCE + BYO CLIs avoids
    OOM kills while Project Host Sprites stay slim at 1 vCPU / 1 GB RAM.
    """
    kind = (workbench_kind or "project_host").strip().lower()
    if combined and (kind != "project_host" or not machine_guest):
        raise ValueError("Combined machine requires a project host and a desktop profile")
    # File-only limits would starve a colocated desktop and Server. Keep the
    # project identity in labels but size combined machines from their profile.
    if kind == "project_host" and not combined:
        return 1, 1.0
    if kind == "personal_agent":
        return 2, 4.0
    if kind == "external_agent":
        return 2, 2.0
    if isinstance(machine_guest, dict):
        cpus = max(1, min(int(machine_guest.get("cpus") or 2), 16))
        ram_gb = max(1.0, min(float(machine_guest.get("memory_mb") or 2048) / 1024.0, 32.0))
        return cpus, round(ram_gb, 2)
    return 2, 2.0


def build_sprite_config(
    artifact: str,
    *,
    workbench_kind: str | None = None,
    machine_guest: dict[str, Any] | None = None,
    combined: bool = False,
    disk_gb: int = DEFAULT_DISK_GB,
    idle_timeout_ms: int = DEFAULT_IDLE_TIMEOUT_MS,
) -> dict[str, Any]:
    """Build ``CreateSpriteRequest.config`` (``image_auth`` never persisted)."""
    cpus, ram_gb = guest_sizing(workbench_kind, machine_guest, combined=combined)
    config: dict[str, Any] = {
        "image_url": artifact,
        "max_cpus": cpus,
        "max_ram_gb": ram_gb,
        "max_disk_gb": max(20, min(int(disk_gb), 1024)),
        "auto_idle": "warm",
        "idle_timeout_ms": max(10_000, min(int(idle_timeout_ms), 86_400_000)),
        "ephemeral_disk": False,
    }
    auth = validate_image_auth(settings.CLOUD_AGENT_SPRITES_IMAGE_AUTH)
    if auth:
        config["image_auth"] = auth
    return config
