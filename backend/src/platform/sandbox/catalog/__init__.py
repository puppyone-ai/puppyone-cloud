"""Sandbox Profiles, Features, and declarative Cloud Computer Catalog.

This package preserves every public symbol previously exported by ``sandbox/catalog.py``
while backing Profiles, OS versions, provider offerings, and placement rules with the
validated JSON files in ``sandbox/catalog/``.

This package is data plus pure functions. It never imports Workspace, Access,
Agent or entitlement code; callers pass policy in. The image-side declaration
is ``agent-worker/sandbox-profiles.json`` and a test keeps both in agreement.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping

from src.config import settings

from .loader import (
    ALL_FAMILIES,
    BASE_PROFILE,
    CATALOG_DIR,
    DEFAULT_FEATURES,
    PERSONAL_AGENT_PROFILE,
    UNIFIED_GUEST,
    VALID_ARCHES,
    VALID_BILLING_UNITS,
    VALID_FAMILIES,
    VALID_IMAGE_KINDS,
    VALID_OFFERING_STATUSES,
    VALID_OS_STATUSES,
    VALID_PREFER_RULES,
    Arch,
    ComputerCatalog,
    MachineGuest,
    Offering,
    OfferingBilling,
    OfferingImage,
    OSFamily,
    OSVersion,
    PlacementRule,
    SandboxFeature,
    SandboxProfile,
    get_catalog,
    load_catalog,
    offering_has_profile_image,
    resolve_offering_image,
    resolve_profile_artifact,
)

# Validated eagerly at import time so malformed catalog JSON fails fast at startup.
_DEFAULT_CATALOG = get_catalog()

FEATURES: Mapping[str, SandboxFeature] = dict(DEFAULT_FEATURES)
PROFILES: Mapping[str, SandboxProfile] = _DEFAULT_CATALOG.profiles

# Workspace settings: the install choice plus each Feature's user toggle.
SETTING_KEYS = frozenset({"desktop", *(f.id for f in FEATURES.values() if f.user_toggle)})


def profile(name: str | None) -> SandboxProfile:
    """The Profile a binding names; bindings written before Profiles are ``base``."""
    selected = name or BASE_PROFILE
    if selected not in PROFILES:
        raise ValueError(f"Unsupported sandbox profile: {selected}")
    return PROFILES[selected]


def binding_profile(binding: Mapping | None) -> SandboxProfile:
    return profile((binding or {}).get("profile"))


def default_profile() -> SandboxProfile:
    return profile(settings.CLOUD_AGENT_SANDBOX_PROFILE)


def validate_settings(value: Mapping) -> dict:
    """A closed set of booleans, plus the operating system chosen at creation."""
    if not isinstance(value, Mapping) or set(value) - SETTING_KEYS - {"platform"}:
        raise ValueError("Unknown sandbox setting")
    if "platform" in value and value["platform"] not in get_catalog().placement:
        raise ValueError("This operating system is not offered")
    if not all(isinstance(item, bool) for key, item in value.items() if key != "platform"):
        raise ValueError("Sandbox settings are booleans")
    return dict(value)


def settings_profile(value: Mapping | None) -> SandboxProfile:
    """Profile a new computer receives: every Cloud Computer uses the unified
    default shape (same image, same 2C2G compute); paid entitlement gates
    Screen viewing and AI desktop/browser access rather than switching OS."""
    _ = value
    return default_profile()


def _active_offering_for_provider(provider_name: str) -> Offering | None:
    return get_catalog().offering_for(provider_name)


def _provider_has_profile_image(selected: SandboxProfile, provider_name: str) -> bool:
    offering = _active_offering_for_provider(provider_name)
    if offering is None:
        return False
    return offering_has_profile_image(offering, selected.id)


def profile_provider(selected: SandboxProfile, default: str, configured) -> str:
    """Provider for a new computer of this Profile: the deployment default when
    it ships the Profile with an image configured, else the first configured
    provider that does. A Profile no configured provider ships keeps the default
    and fails closed."""
    if selected.id in {BASE_PROFILE, PERSONAL_AGENT_PROFILE}:
        return default
    if _provider_has_profile_image(selected, default):
        return default
    return next(
        (name for name in configured if _provider_has_profile_image(selected, name)),
        default,
    )


def profile_artifact(selected: SandboxProfile, provider, name: str | None = None) -> str:
    """Pinned image for a new binding; ValueError when this deployment lacks it."""
    if selected.id in {BASE_PROFILE, PERSONAL_AGENT_PROFILE}:
        return provider.artifact(settings.CLOUD_AGENT_IMAGE)
    provider_name = name or provider.name
    offering = _active_offering_for_provider(provider_name)
    if offering is None:
        raise ValueError(f"Sandbox profile {selected.id} has no {provider_name} image")
    if offering.image.kind == "bundle" and selected.id not in offering.image.profile_refs:
        artifact = provider.artifact(settings.CLOUD_AGENT_IMAGE)
    else:
        artifact = resolve_offering_image(offering, profile_id=selected.id)
    if not artifact:
        raise ValueError(f"Sandbox profile {selected.id} has no {provider_name} image")
    return artifact


def disabled_features() -> frozenset[str]:
    return frozenset(
        name.strip()
        for name in settings.CLOUD_AGENT_SANDBOX_DISABLED_FEATURES.split(",")
        if name.strip()
    )


def preview_features() -> tuple[str, ...]:
    names = [
        name.strip()
        for name in settings.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.split(",")
        if name.strip()
    ]
    unknown = set(names) - set(FEATURES)
    if unknown:
        raise ValueError(f"Unknown sandbox preview features: {sorted(unknown)}")
    return tuple(dict.fromkeys(names))


def resolve_features(
    selected: SandboxProfile,
    user_settings: Mapping | None = None,
    entitled: Callable[[str], bool] | None = None,
) -> list[dict]:
    """Policy view of every registered Feature for one bound Profile. It never
    contacts the machine; using a Feature still requires the running image to
    declare its runtime capability.

    Reasons, first match wins: ``not_installed`` (the Profile lacks it),
    ``disabled`` (deployment switch), ``not_entitled``, ``user_disabled``
    (workspace toggle) and ``requires`` (a required Feature is unavailable).
    Preview Features are reported for client layout work on Profiles that do
    not ship them; the machine has nothing behind them.
    """
    disabled = disabled_features()
    previews = set(preview_features()) - set(selected.features)
    choices = user_settings or {}
    reasons = {}
    for name, feature in FEATURES.items():
        reason = None
        if name not in selected.features and name not in previews:
            reason = "not_installed"
        elif name in disabled:
            reason = "disabled"
        elif feature.entitlement and entitled is not None and not entitled(feature.entitlement):
            reason = "not_entitled"
        elif feature.user_toggle and choices.get(name) is False:
            reason = "user_disabled"
        elif name not in previews and any(reasons.get(r) for r in feature.requires):
            reason = "requires"
        reasons[name] = reason
    return [
        {
            "id": name,
            "surface": feature.surface,
            "transport": feature.transport,
            "installed": name in selected.features,
            "enabled": reasons[name] is None,
            "reason": reasons[name],
            "preview": name in previews,
        }
        for name, feature in FEATURES.items()
    ]


def enabled_features(selected: SandboxProfile, entitled=None) -> tuple[str, ...]:
    """Features the machine starts services for. Owner toggles only withdraw
    access, so they never change what the machine runs; previews never reach it.
    """
    return tuple(
        item["id"]
        for item in resolve_features(selected, None, entitled)
        if item["enabled"] and item["installed"]
    )


__all__ = [
    "ALL_FAMILIES",
    "BASE_PROFILE",
    "CATALOG_DIR",
    "FEATURES",
    "PERSONAL_AGENT_PROFILE",
    "PROFILES",
    "SETTING_KEYS",
    "UNIFIED_GUEST",
    "VALID_ARCHES",
    "VALID_BILLING_UNITS",
    "VALID_FAMILIES",
    "VALID_IMAGE_KINDS",
    "VALID_OFFERING_STATUSES",
    "VALID_OS_STATUSES",
    "VALID_PREFER_RULES",
    "Arch",
    "ComputerCatalog",
    "MachineGuest",
    "OSFamily",
    "OSVersion",
    "Offering",
    "OfferingBilling",
    "OfferingImage",
    "PlacementRule",
    "SandboxFeature",
    "SandboxProfile",
    "binding_profile",
    "default_profile",
    "disabled_features",
    "enabled_features",
    "get_catalog",
    "load_catalog",
    "offering_has_profile_image",
    "preview_features",
    "profile",
    "profile_artifact",
    "profile_provider",
    "resolve_features",
    "resolve_offering_image",
    "resolve_profile_artifact",
    "settings_profile",
    "validate_settings",
]
