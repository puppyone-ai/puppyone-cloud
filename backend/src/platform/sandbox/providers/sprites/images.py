"""Unified OCI image digest pinning (Sprites 2), bundle pinning (Sprites 1), and sizing."""

from __future__ import annotations

import base64
import re
from typing import Any, Literal

from src.config import settings

from .api.v1 import resolved_v1_bundle_path, resolved_v1_bundle_sha256

OCI_DIGEST_RE = re.compile(r"[^\s@]+@sha256:[0-9a-f]{64}\Z")
LEGACY_BUNDLE_RE = re.compile(r"sha256:[0-9a-f]{64}\Z")

DEFAULT_DISK_GB = 100
DEFAULT_IDLE_TIMEOUT_MS = 30_000

SpritesApiMode = Literal["v1", "v2"]


def is_oci_image_artifact(artifact: str | None) -> bool:
    return bool(artifact and OCI_DIGEST_RE.fullmatch(artifact))


def is_legacy_bundle_artifact(artifact: str | None) -> bool:
    return bool(artifact and LEGACY_BUNDLE_RE.fullmatch(artifact))


def sprites_api_mode() -> SpritesApiMode:
    raw = (getattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2") or "v2").strip().lower()
    if raw == "v1":
        return "v1"
    return "v2"


def resolve_api_version(
    *,
    resource: dict[str, Any] | None = None,
    binding: dict[str, Any] | None = None,
    artifact: str | None = None,
) -> SpritesApiMode:
    """Resolve whether one Sprite belongs to Sprites 1 (``v1``) or Sprites 2 (``v2``)."""
    for container in (resource, binding):
        if isinstance(container, dict):
            explicit = str(container.get("api_version") or "").strip().lower()
            if explicit in {"v1", "v2"}:
                return explicit  # type: ignore[return-value]
    candidate = artifact
    if not candidate and isinstance(resource, dict):
        candidate = resource.get("image_id")
    if not candidate and isinstance(binding, dict):
        candidate = binding.get("artifact")
    if is_legacy_bundle_artifact(candidate):
        return "v1"
    if is_oci_image_artifact(candidate):
        return "v2"
    return sprites_api_mode()


def configured_artifact(api_mode: str | None = None) -> str:
    """Return the active pinned Sprites artifact for ``v1`` (bundle) or ``v2`` (OCI image)."""
    mode = (api_mode or sprites_api_mode()).strip().lower()
    if mode == "v1":
        digest = resolved_v1_bundle_sha256()
        return f"sha256:{digest}" if digest else ""
    image = (settings.CLOUD_AGENT_SPRITES_IMAGE or "").strip()
    if image:
        return image
    if settings.CLOUD_AGENT_SPRITES_SHA256:
        return "sha256:" + settings.CLOUD_AGENT_SPRITES_SHA256
    return ""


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


def validate_artifact(artifact: str | None, resource: dict[str, Any] | None = None) -> None:
    if not (settings.CLOUD_AGENT_SPRITES_TOKEN or "").strip():
        raise ValueError("Sprites requires CLOUD_AGENT_SPRITES_TOKEN")
    version = resolve_api_version(resource=resource, artifact=artifact)
    if version == "v1":
        if not is_legacy_bundle_artifact(artifact):
            raise ValueError("Sprites v1 requires a pinned worker bundle digest (sha256:...)")
        if resource and resource.get("image_id") not in {None, artifact}:
            raise ValueError("Sprites artifact differs from the persisted binding")
        if not resource and not resolved_v1_bundle_path():
            raise ValueError("Sprites v1 worker bundle is not configured")
        return
    if not is_oci_image_artifact(artifact):
        raise ValueError("Sprites requires a digest-pinned OCI image (repo@sha256:...)")
    if resource and resource.get("image_id") not in {None, artifact}:
        raise ValueError("Sprites artifact differs from the persisted binding")
    validate_image_auth(settings.CLOUD_AGENT_SPRITES_IMAGE_AUTH)


def guest_sizing(
    workbench_kind: str | None,
    machine_guest: dict[str, Any] | None = None,
) -> tuple[int, float]:
    """Select ``(max_cpus, max_ram_gb)`` per workspace role.

    Sprites 2 bills RAM by actual consumption (up to 16 GB ceiling), so giving
    Personal Agent Sprites 4 GB headroom for Chromium + XFCE + BYO CLIs avoids
    OOM kills while Project Host Sprites stay slim at 1 vCPU / 1 GB RAM.
    """
    kind = (workbench_kind or "project_host").strip().lower()
    if kind == "project_host":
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
    disk_gb: int = DEFAULT_DISK_GB,
    idle_timeout_ms: int = DEFAULT_IDLE_TIMEOUT_MS,
) -> dict[str, Any]:
    """Build ``CreateSpriteRequest.config`` (``image_auth`` never persisted)."""
    cpus, ram_gb = guest_sizing(workbench_kind, machine_guest)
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
