"""Cloud Computer placement policy, fixed ranking rules, and additive binding helpers.

Selects a catalog ``Offering`` and produces binding metadata from a provider-free
``ComputerRequest`` while preserving exact legacy selection semantics for existing
deployments and Project-Host affinity.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from importlib import import_module
from typing import Any

from src.config import settings
from src.shared_types.compute_target import TARGETS

from ..catalog import (
    BASE_PROFILE,
    PERSONAL_AGENT_PROFILE,
    PROFILES,
    Arch,
    ComputerCatalog,
    Offering,
    OSFamily,
    PlacementRule,
    SandboxProfile,
    get_catalog,
    profile_provider,
    resolve_offering_image,
    settings_profile,
)
from ..control.registry import SINGLE, selected_deployment
from ..identity import OCI, bound_provider, configured_provider, target_id
from ..platforms import LEGACY_PLATFORM
from ..port import REGISTERED_PROVIDERS, RuntimeCapabilities


@dataclass(frozen=True)
class ComputerRequest:
    """Provider-free request describing what kind of Cloud Computer is needed."""

    profile: str | None = None
    platform: OSFamily | None = None
    os_version: str | None = None
    arch: Arch | None = None
    region: str | None = None
    project_id: str | None = None
    user_id: str | None = None
    host_row: Mapping[str, Any] | None = None
    row: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class BindingMetadata:
    """Normalized read view of a persisted ``cloud_workbenches.binding`` payload.

    Legacy bindings written before multi-platform metadata lack ``platform`` and
    ``os_version``; they are read as ``platform="linux"`` and ``os_version="legacy"``
    without mutating the database.
    """

    provider: str | None
    profile: str
    artifact: str | None
    platform: str
    os_version: str
    arch: str | None
    offering: str | None
    catalog_version: str | None
    is_legacy: bool


@dataclass(frozen=True)
class PlacementDecision:
    """Resolved provider, workload profile, catalog offering, and binding fields."""

    provider: str
    profile: SandboxProfile
    offering: Offering
    platform: OSFamily
    os_version: str
    arch: Arch
    catalog_version: str
    artifact: str | None = None
    binding_extras: Mapping[str, Any] = field(default_factory=dict)

    def binding(self, artifact: str | None = None) -> dict[str, Any]:
        """Build the persisted ``cloud_workbenches.binding`` dict with additive metadata."""
        if self.artifact is not None:
            if artifact is not None and artifact != self.artifact:
                raise ValueError("Artifact differs from the selected offering")
            artifact = self.artifact
        if self.artifact is not None and not artifact:
            raise ValueError(f"No artifact configured for {self.provider}/{self.profile.id}")
        return {
            "provider": self.provider,
            "profile": self.profile.id,
            "artifact": artifact,
            "platform": self.platform,
            "os_version": self.os_version,
            "arch": self.arch,
            "offering": self.offering.id,
            "catalog_version": self.catalog_version,
            **self.binding_extras,
        }


def read_binding_metadata(binding: Mapping[str, Any] | None) -> BindingMetadata:
    """Read multi-platform metadata from a binding; legacy rows default to linux/legacy."""
    data = binding if isinstance(binding, Mapping) else {}
    raw_platform = data.get("platform")
    raw_os_version = data.get("os_version")
    is_legacy = not (
        isinstance(raw_platform, str)
        and bool(raw_platform.strip())
        and isinstance(raw_os_version, str)
        and bool(raw_os_version.strip())
    )
    return BindingMetadata(
        provider=str(data["provider"]) if data.get("provider") else None,
        profile=str(data.get("profile") or BASE_PROFILE),
        artifact=str(data["artifact"]) if data.get("artifact") else None,
        platform=raw_platform.strip()
        if isinstance(raw_platform, str) and raw_platform.strip()
        else LEGACY_PLATFORM,
        os_version=raw_os_version.strip()
        if isinstance(raw_os_version, str) and raw_os_version.strip()
        else "legacy",
        arch=str(data["arch"]) if data.get("arch") else None,
        offering=str(data["offering"]) if data.get("offering") else None,
        catalog_version=str(data["catalog_version"]) if data.get("catalog_version") else None,
        is_legacy=is_legacy,
    )


def resolve_default_provider() -> str:
    """Resolve the active deployment's default sandbox provider."""
    selected = settings.configured_compute_provider()
    if selected not in REGISTERED_PROVIDERS:
        raise ValueError(f"Unsupported Agent sandbox provider: {selected}")
    return selected


def resolve_workspace_providers(default: str | None = None) -> tuple[str, ...]:
    """Default provider for new workspaces plus explicitly retained providers for old bindings."""
    if not settings.CLOUD_COMPUTE_ENABLED:
        return ()
    selected = configured_provider(default) if default is not None else resolve_default_provider()
    existing = [
        configured_provider(name.strip())
        for name in settings.CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS.split(",")
        if name.strip()
    ]
    if any(name not in REGISTERED_PROVIDERS for name in existing):
        raise ValueError("Unsupported existing workspace provider")
    if (
        settings.APP_ENV in {"staging", "production"}
        and settings.COMPUTE_ISOLATION != "trusted_single_tenant"
        and "docker" in {selected, *existing}
    ):
        raise ValueError("Hosted workspaces cannot use Docker")
    return tuple(dict.fromkeys([selected, *existing]))


def resolve_project_provider(
    host_row: Mapping[str, Any] | None = None,
    default: str | None = None,
) -> str:
    """Resolve provider under project-host affinity (non-Host workbenches follow their Host)."""
    if isinstance(host_row, Mapping) and host_row.get("state") != "retired":
        binding, resource = host_row.get("binding"), host_row.get("resource")
        if binding or resource:
            name = bound_provider(binding, resource)
            if name not in REGISTERED_PROVIDERS:
                raise ValueError(f"Unsupported Agent sandbox provider: {name}")
            return name
    return configured_provider(default) if default else resolve_default_provider()


def _price_sort_key(offering: Offering) -> float:
    price = offering.billing.price
    for key in ("usd_per_hour", "usd_per_day", "usd_per_month"):
        val = price.get(key)
        if isinstance(val, int | float) and not isinstance(val, bool):
            return float(val)
    return float("inf")


def sort_offerings(
    candidates: Sequence[Offering],
    *,
    rule: PlacementRule,
    preferred_region: str | None = None,
) -> list[Offering]:
    """Rank candidate offerings using only the fixed allowlisted ``prefer`` rule names."""
    provider_rank = {name: idx for idx, name in enumerate(rule.providers)}
    fallback_rank = len(provider_rank)
    region = (preferred_region or "").strip().lower() or None

    if rule.prefer == "listed_order":
        return sorted(
            candidates,
            key=lambda item: (provider_rank.get(item.provider, fallback_rank), item.id),
        )
    if rule.prefer == "cheapest":
        return sorted(
            candidates,
            key=lambda item: (
                _price_sort_key(item),
                provider_rank.get(item.provider, fallback_rank),
                item.id,
            ),
        )
    if rule.prefer == "nearest_region_then_cheapest":
        return sorted(
            candidates,
            key=lambda item: (
                0 if (region is not None and region in item.regions) else 1,
                _price_sort_key(item),
                provider_rank.get(item.provider, fallback_rank),
                item.id,
            ),
        )
    raise ValueError(f"Unsupported placement prefer rule: {rule.prefer!r}")


def _resolve_profile(
    request: ComputerRequest,
    *,
    single_host_desktop: bool,
    catalog: ComputerCatalog,
) -> SandboxProfile:
    if request.profile is not None:
        selected = catalog.profiles.get(request.profile) or PROFILES.get(request.profile)
        if selected is None:
            raise ValueError(f"Unsupported sandbox profile: {request.profile}")
        return selected
    row = request.row if isinstance(request.row, Mapping) else {}
    if row.get("workbench_kind") == PERSONAL_AGENT_PROFILE:
        return catalog.profiles[PERSONAL_AGENT_PROFILE]
    if row.get("is_default") and not row.get("agent_registration_id"):
        return (
            catalog.profiles["desktop"] if single_host_desktop else catalog.profiles[BASE_PROFILE]
        )
    return settings_profile(row.get("sandbox_settings"))


def _validate_version_for_profile(
    catalog: ComputerCatalog,
    os_version_id: str,
    profile: SandboxProfile,
) -> None:
    version = catalog.os_versions.get(os_version_id)
    if version is None:
        raise ValueError(f"Unsupported OS version: {os_version_id}")
    if version.status == "retired":
        raise ValueError(f"OS version {os_version_id!r} is retired and cannot be allocated")
    if version.family not in profile.families:
        raise ValueError(f"Profile {profile.id!r} does not support platform {version.family!r}")
    if not version.agent_runtime:
        raise ValueError(f"OS version {os_version_id!r} does not support the PuppyOne runtime")
    if "desktop" in profile.features and not version.computer_use:
        raise ValueError(f"OS version {os_version_id!r} does not support computer_use/desktop")


def _adapter_capabilities(
    provider_name: str,
    *,
    host_row: Mapping[str, Any] | None = None,
    api_version: str | None = None,
) -> RuntimeCapabilities:
    """Query ``RuntimeCapabilities`` directly from the registered provider adapter.

    Capabilities have a single source of truth on each adapter's ``capabilities`` /
    ``capabilities_for`` declaration rather than being duplicated in catalog JSON.
    """
    spec = REGISTERED_PROVIDERS.get(provider_name)
    if spec is None:
        return RuntimeCapabilities(recovery_backend=None)
    module_name, factory_name = spec
    sandbox_pkg = (__package__ or "src.platform.sandbox.placement").rsplit(".", 1)[0]
    cls = getattr(import_module(module_name, package=sandbox_pkg), factory_name)
    resolver = getattr(cls, "capabilities_for", None)
    if callable(resolver):
        binding: dict[str, Any] | None = None
        resource: dict[str, Any] | None = None
        if isinstance(host_row, Mapping):
            raw_b = host_row.get("binding")
            raw_r = host_row.get("resource")
            if isinstance(raw_b, Mapping):
                binding = dict(raw_b)
            if isinstance(raw_r, Mapping):
                resource = dict(raw_r)
        if binding is None and api_version is not None:
            binding = {"provider": provider_name, "api_version": api_version}
        elif binding is not None and api_version is not None and "api_version" not in binding:
            binding = {**binding, "api_version": api_version}
        return resolver(binding=binding, resource=resource)
    return cls.capabilities


def _is_single_host_desktop(caps: RuntimeCapabilities) -> bool:
    return caps.topology == "single_host" and bool(caps.streams & {"screen", "screen_signal"})


def _decision_from_offering(
    catalog: ComputerCatalog,
    offering: Offering,
    profile: SandboxProfile,
    plan=None,
    *,
    region: str | None = None,
) -> PlacementDecision:
    version = catalog.os_versions[offering.os_version]
    _validate_version_for_profile(catalog, offering.os_version, profile)
    extras = {}
    artifact = None
    target = TARGETS.get(offering.provider)
    if target and target.bound_image:
        if "desktop" in profile.features and "screen" not in _adapter_capabilities(offering.provider).streams:
            raise ValueError("Provider does not support the desktop profile")
        if target.generation != offering.api_version:
            raise ValueError("Inconsistent provider catalog generation")
        caps = _adapter_capabilities(offering.provider)
        if plan:
            if plan.provider != offering.provider or version.family != "linux":
                raise ValueError("Deployment is incompatible with this offering")
            caps = plan.capabilities(caps)
        if plan == SINGLE:
            artifact = settings.CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE.strip()
            if not OCI.fullmatch(artifact):
                raise ValueError("Single requires a digest-pinned Single image")
        else:
            artifact = resolve_offering_image(offering, profile_id=profile.id)
        extras = {
            **({"api_version": target.generation} if target.generation else {}),
            **(plan.metadata() if plan else {}),
            "binding_version": 2,
            "target_id": target_id(offering.provider),
            "topology": caps.topology,
            "workspace_link": caps.host_export_transport,
            "transport": caps.transport,
            "artifact_kind": offering.image.kind,
        }
    if region:
        extras["region"] = region
    return PlacementDecision(
        provider=offering.provider,
        profile=profile,
        offering=offering,
        platform=version.family,
        os_version=offering.os_version,
        arch=offering.arch,
        catalog_version=catalog.catalog_version,
        artifact=artifact,
        binding_extras=extras,
    )


def select_computer(
    request: ComputerRequest | None = None,
    *,
    default_provider_name: str | None = None,
    catalog: ComputerCatalog | None = None,
) -> PlacementDecision:
    """Select an offering and profile for a new or upgraded Cloud Computer."""
    if not settings.CLOUD_COMPUTE_ENABLED:
        raise ValueError("Cloud compute is disabled")
    req = request if request is not None else ComputerRequest()
    cat = catalog if catalog is not None else get_catalog()

    effective_default = (
        configured_provider(default_provider_name)
        if default_provider_name
        else resolve_default_provider()
    )
    preferred = resolve_project_provider(req.host_row, default=effective_default)
    pinned = bool(
        req.host_row
        and req.host_row.get("state") != "retired"
        and (req.host_row.get("binding") or req.host_row.get("resource"))
    )
    plan = selected_deployment(req.row, req.host_row)
    if plan:
        if pinned and preferred != plan.provider:
            raise ValueError("Cannot change a bound provider")
        if plan.provider not in resolve_workspace_providers(effective_default):
            raise ValueError("Deployment provider not configured")
        preferred = plan.provider
    spec = TARGETS.get(preferred)
    if (
        pinned
        and not (req.row and req.row.get("binding") and req.row.get("state") != "retired")
        and spec and spec.member_switch
        and not getattr(settings, spec.member_switch)
    ):
        raise ValueError("New members disabled for this target")
    if req.row and req.row.get("host_workbench_id") and not pinned:
        raise ValueError("Project host binding is required")

    # Explicit multi-OS / explicit OS-version / explicit region selection path.
    explicit_catalog_query = (
        req.os_version is not None
        or (req.platform is not None and req.platform != "linux")
        or req.region is not None
    )
    if explicit_catalog_query:
        return _select_by_catalog_rules(
            req, cat, pinned=preferred if pinned or plan else None, default=effective_default
        )

    # Default Linux deployment path: exact parity with existing provider & profile selection.
    preferred_caps = _adapter_capabilities(preferred, host_row=req.host_row)
    if plan:
        preferred_caps = plan.capabilities(preferred_caps)
    single_host_desktop = _is_single_host_desktop(preferred_caps)
    selected_profile = _resolve_profile(
        req,
        single_host_desktop=single_host_desktop,
        catalog=cat,
    )

    if pinned or plan:
        chosen_provider = preferred
    else:
        chosen_provider = profile_provider(
            selected_profile,
            preferred,
            [
                p
                for p in resolve_workspace_providers(effective_default)
                if p == preferred or not (p in TARGETS and TARGETS[p].retained_only)
            ],
        )

    chosen_offering = cat.offering_for(chosen_provider, arch=req.arch)
    if chosen_offering is None:
        raise ValueError(
            f"No enabled catalog offering for provider={chosen_provider!r} (arch={req.arch!r})"
        )
    return _decision_from_offering(cat, chosen_offering, selected_profile, plan)


def _select_by_catalog_rules(
    req: ComputerRequest,
    cat: ComputerCatalog,
    *,
    pinned: str | None,
    default: str,
) -> PlacementDecision:
    target_family: str | None = req.platform
    if req.os_version is not None:
        version = cat.os_versions.get(req.os_version)
        if version is None:
            raise ValueError(f"Unsupported OS version: {req.os_version}")
        if version.status == "retired":
            raise ValueError(f"OS version {req.os_version!r} is retired and cannot be allocated")
        if target_family is not None and target_family != version.family:
            raise ValueError(
                f"OS version {req.os_version!r} belongs to {version.family!r}, not {target_family!r}"
            )
        target_family = version.family

    family = target_family or "linux"
    rule = cat.placement.get(family)
    if rule is None:
        raise ValueError(f"No placement rule configured for platform {family!r}")

    # Resolve profile first with provisional topology check (explicit OS/region queries default to base/settings).
    selected_profile = _resolve_profile(req, single_host_desktop=False, catalog=cat)
    if family not in selected_profile.families:
        raise ValueError(f"Profile {selected_profile.id!r} does not support platform {family!r}")

    candidates = list(
        cat.offerings_for_family(
            family,
            os_version=req.os_version,
            arch=req.arch,
            enabled_only=True,
            require_agent_runtime=True,
            require_computer_use=("desktop" in selected_profile.features),
        )
    )
    allowed_providers = set(rule.providers)
    if pinned:
        allowed_providers &= {pinned}
    elif family == "linux":
        # Retained providers are only eligible for their own existing projects.
        allowed_providers &= {default}
    candidates = [item for item in candidates if item.provider in allowed_providers]
    # Explicit non-Linux residency is a constraint, never a price preference.
    # Keep existing Linux requests and old bindings byte-for-byte compatible.
    region = None
    if family != LEGACY_PLATFORM and req.region is not None:
        region = req.region.strip().lower()
        if not region or region == "auto":
            raise ValueError("An explicit deployment region is required")
        candidates = [item for item in candidates if region in item.regions]
    if not candidates:
        raise ValueError(
            f"No enabled offering matches platform={family!r}, os_version={req.os_version!r}, "
            f"arch={req.arch!r}, profile={selected_profile.id!r}"
        )
    ranked = sort_offerings(candidates, rule=rule, preferred_region=req.region)
    chosen = ranked[0]
    chosen_caps = _adapter_capabilities(
        chosen.provider,
        host_row=req.host_row,
        api_version=chosen.api_version,
    )
    plan = selected_deployment(req.row, req.host_row)
    if plan:
        chosen_caps = plan.capabilities(chosen_caps)
    if (
        req.profile is None
        and _is_single_host_desktop(chosen_caps)
        and isinstance(req.row, Mapping)
        and req.row.get("is_default")
        and not req.row.get("agent_registration_id")
    ):
        selected_profile = cat.profiles["desktop"]
    return _decision_from_offering(cat, chosen, selected_profile, plan, region=region)
