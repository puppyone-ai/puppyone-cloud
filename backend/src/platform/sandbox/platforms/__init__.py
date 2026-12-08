"""Guest platforms: one in-machine layout per OS family.

Callers ask ``guest_platform_for(binding)`` instead of spelling in-machine paths.
Adding an OS family means adding one module here and listing it in
``GUEST_PLATFORMS``; it starts ``reserved`` and becomes ``available`` once its
guest runtime and provisioning layers are accepted.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .linux import LINUX
from .macos import MACOS
from .port import (
    LEGACY_PLATFORM,
    STREAM_ENTRIES,
    GuestPlatform,
    LayerScripts,
    PlatformStatus,
    PlatformUnavailable,
)
from .windows import WINDOWS

GUEST_PLATFORMS: dict[str, GuestPlatform] = {
    platform.family: platform for platform in (LINUX, WINDOWS, MACOS)
}


def guest_platform(family: str | None = None) -> GuestPlatform:
    """Return the guest platform for ``family`` (legacy/None reads as Linux)."""
    selected = (family or LEGACY_PLATFORM).strip().lower()
    try:
        return GUEST_PLATFORMS[selected]
    except KeyError:
        raise ValueError(f"Unknown guest platform: {family!r}") from None


def platform_family(
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> str:
    """OS family recorded on a binding (or resource); legacy rows read as Linux."""
    for source in (binding, resource):
        if isinstance(source, Mapping):
            raw = source.get("platform")
            if isinstance(raw, str) and raw.strip():
                return raw.strip().lower()
    return LEGACY_PLATFORM


def guest_platform_for(
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> GuestPlatform:
    """Guest platform of an existing computer, from its persisted binding."""
    return guest_platform(platform_family(binding, resource))


def available_families() -> frozenset[str]:
    """OS families whose guest runtime is usable today."""
    return frozenset(family for family, item in GUEST_PLATFORMS.items() if item.available)


def require_available(platform: GuestPlatform) -> GuestPlatform:
    """Return ``platform`` or raise ``PlatformUnavailable`` when it is only reserved."""
    if not platform.available:
        reason = platform.reserved_reason or "reserved"
        raise PlatformUnavailable(f"Guest platform {platform.family!r} is reserved: {reason}")
    return platform


__all__ = [
    "GUEST_PLATFORMS",
    "LEGACY_PLATFORM",
    "LINUX",
    "MACOS",
    "STREAM_ENTRIES",
    "WINDOWS",
    "GuestPlatform",
    "LayerScripts",
    "PlatformStatus",
    "PlatformUnavailable",
    "available_families",
    "guest_platform",
    "guest_platform_for",
    "platform_family",
    "require_available",
]
