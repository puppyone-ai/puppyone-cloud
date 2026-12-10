"""Declarative Cloud Computer catalog loader, validator, and transitional image resolver.

Reads JSON specifications under ``backend/src/platform/sandbox/catalog/``:
- ``profiles.json`` — workload profiles (features, guest shape, persist paths, OS families)
- ``os_versions.json`` — OS versions, architectures, lifecycle status, runtime/desktop support
- ``offerings/<provider>.json`` — per-provider OS/arch offerings, images, regions, billing
- ``placement.json`` — per-OS-family provider preference order and fixed selection strategies

Pure data plus pure validation functions: never imports Workspace, Access, Agent,
entitlements, or provider adapter implementations.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from src.config import settings

from ..platforms import GUEST_PLATFORMS
from ..port import REGISTERED_PROVIDERS

CATALOG_DIR = Path(__file__).resolve().parent
DEFAULT_LAYERS_DIR = Path(__file__).resolve().parents[4] / "agent-worker" / "layers"
DEFAULT_BAKED_V1_BUNDLE_PATH = Path("/opt/runtime/worker.tar.gz")
DEFAULT_BAKED_V1_SHA256_PATH = Path("/opt/runtime/worker.sha256")
_SHA256_HEX_RE = re.compile(r"[0-9a-f]{64}\Z")

BASE_PROFILE = "base"
PERSONAL_AGENT_PROFILE = "personal_agent"

OSFamily = Literal["linux", "windows", "macos"]
Arch = Literal["x86_64", "arm64"]
OSVersionStatus = Literal["available", "deprecated", "retired"]
OfferingStatus = Literal["enabled", "disabled"]
ImageKind = Literal["oci", "template", "snapshot", "bundle"]
BillingUnit = Literal["second", "day", "month"]
PreferRule = Literal["listed_order", "nearest_region_then_cheapest", "cheapest"]

ALL_FAMILIES: tuple[OSFamily, ...] = ("linux", "windows", "macos")
VALID_FAMILIES: frozenset[str] = frozenset(ALL_FAMILIES)
VALID_ARCHES: frozenset[str] = frozenset({"x86_64", "arm64"})
VALID_OS_STATUSES: frozenset[str] = frozenset({"available", "deprecated", "retired"})
VALID_OFFERING_STATUSES: frozenset[str] = frozenset({"enabled", "disabled"})
VALID_IMAGE_KINDS: frozenset[str] = frozenset({"oci", "template", "snapshot", "bundle"})
VALID_BILLING_UNITS: frozenset[str] = frozenset({"second", "day", "month"})
VALID_PREFER_RULES: frozenset[str] = frozenset(
    {"listed_order", "nearest_region_then_cheapest", "cheapest"}
)
VALID_API_VERSIONS: frozenset[str] = frozenset({"v1", "v2"})


@dataclass(frozen=True)
class SandboxFeature:
    id: str
    # Capability name the running image must declare in runtime-manifest.json.
    runtime_capability: str
    # Client entry kind (for example "screen"); None for capabilities without UI.
    surface: str | None = None
    # Wire format of a streamed surface; the client picks its viewer by it.
    transport: str | None = None
    # Features that must be available for this one to be.
    requires: tuple[str, ...] = ()
    # Organization entitlement feature key; None means not plan-gated.
    entitlement: str | None = None
    # Whether the workspace owner may switch it off without rebuilding the machine.
    user_toggle: bool = False


@dataclass(frozen=True)
class MachineGuest:
    cpus: int
    memory_mb: int

    def as_dict(self) -> dict[str, int]:
        return {"cpus": self.cpus, "memory_mb": self.memory_mb}


@dataclass(frozen=True)
class SandboxProfile:
    id: str
    features: tuple[str, ...]
    guest: MachineGuest
    # Paths besides /workspace kept on the persistent disk.
    persist_paths: tuple[str, ...] = ()
    # OS families permitted for this workload profile (defaults to all families).
    families: tuple[str, ...] = ALL_FAMILIES


UNIFIED_GUEST = MachineGuest(cpus=2, memory_mb=2048)

DEFAULT_FEATURES: Mapping[str, SandboxFeature] = {
    feature.id: feature
    for feature in (
        SandboxFeature("desktop", "desktop", entitlement="desktop"),
        SandboxFeature(
            "screen_stream",
            "screen_stream",
            surface="screen",
            transport="vnc",
            requires=("desktop",),
            user_toggle=True,
        ),
        SandboxFeature("browser", "browser", requires=("desktop",)),
        # The PuppyOne Host (ADR-025 decision A): every new cloud computer
        # carries one, enrolled as its owner's device. No client surface.
        SandboxFeature("puppyone_host", "puppyone_host"),
    )
}


@dataclass(frozen=True)
class OSVersion:
    id: str
    family: OSFamily
    display_name: str
    arch: tuple[Arch, ...]
    status: OSVersionStatus
    agent_runtime: bool
    computer_use: bool
    supported_until: date | None = None
    known_issues: tuple[str, ...] = ()
    not_offered: bool = False


@dataclass(frozen=True)
class OfferingImage:
    kind: ImageKind
    ref: str
    fallback_sha256_setting: str | None = None
    profile_refs: Mapping[str, str | None] = field(default_factory=dict)


@dataclass(frozen=True)
class OfferingBilling:
    unit: BillingUnit
    price: Mapping[str, float | int | None] = field(default_factory=dict)
    minimum: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class Offering:
    id: str
    provider: str
    os_version: str
    arch: Arch
    image: OfferingImage
    regions: tuple[str, ...]
    billing: OfferingBilling
    status: OfferingStatus
    api_version: str | None = None


@dataclass(frozen=True)
class PlacementRule:
    family: OSFamily
    providers: tuple[str, ...]
    prefer: PreferRule = "listed_order"


@dataclass(frozen=True)
class ComputerCatalog:
    profiles: Mapping[str, SandboxProfile]
    os_versions: Mapping[str, OSVersion]
    offerings: Mapping[str, Offering]
    offerings_by_provider: Mapping[str, tuple[Offering, ...]]
    placement: Mapping[str, PlacementRule]
    catalog_version: str

    def offering_for(
        self,
        provider: str,
        *,
        os_version: str | None = None,
        arch: str | None = None,
        api_version: str | None = None,
        enabled_only: bool = True,
    ) -> Offering | None:
        """Select a matching offering for ``provider`` (optionally scoped by version/arch/api)."""
        candidates = self.offerings_by_provider.get(provider, ())
        matches = [
            item
            for item in candidates
            if (not enabled_only or item.status == "enabled")
            and (os_version is None or item.os_version == os_version)
            and (arch is None or item.arch == arch)
            and (api_version is None or item.api_version == api_version)
        ]
        if matches:
            return matches[0]
        return None

    def offerings_for_family(
        self,
        family: str,
        *,
        os_version: str | None = None,
        arch: str | None = None,
        enabled_only: bool = True,
        require_agent_runtime: bool = False,
        require_computer_use: bool = False,
    ) -> tuple[Offering, ...]:
        """Return offerings matching an OS family and optional filters."""
        result: list[Offering] = []
        for item in self.offerings.values():
            if enabled_only and item.status != "enabled":
                continue
            version = self.os_versions[item.os_version]
            if version.family != family:
                continue
            if version.status == "retired":
                continue
            if os_version is not None and item.os_version != os_version:
                continue
            if arch is not None and item.arch != arch:
                continue
            if require_agent_runtime and not version.agent_runtime:
                continue
            if require_computer_use and not version.computer_use:
                continue
            result.append(item)
        return tuple(result)


def _positive_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{label} must be a positive integer")
    return value


def _str_list(value: Any, label: str, *, allow_empty: bool = True) -> tuple[str, ...]:
    if not isinstance(value, list) or any(not isinstance(x, str) or not x.strip() for x in value):
        raise ValueError(f"{label} must be a list of non-empty strings")
    if not allow_empty and not value:
        raise ValueError(f"{label} must not be empty")
    return tuple(dict.fromkeys(x.strip() for x in value))


def _load_json(path: Path) -> Any:
    if not path.is_file():
        raise FileNotFoundError(f"Missing catalog file: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def _parse_profiles(raw: Any, features: Mapping[str, SandboxFeature]) -> dict[str, SandboxProfile]:
    if not isinstance(raw, dict) or not raw:
        raise ValueError("profiles.json must be a non-empty JSON object")
    profiles: dict[str, SandboxProfile] = {}
    for profile_id, entry in raw.items():
        if not isinstance(profile_id, str) or not profile_id.strip():
            raise ValueError("Profile ID must be a non-empty string")
        if not isinstance(entry, dict):
            raise ValueError(f"Profile {profile_id!r} must be a JSON object")
        feat_names = _str_list(entry.get("features", []), f"Profile {profile_id!r} features")
        unknown_features = set(feat_names) - set(features)
        if unknown_features:
            raise ValueError(
                f"Profile {profile_id!r} references unknown features: {sorted(unknown_features)}"
            )
        guest_raw = entry.get("guest")
        if not isinstance(guest_raw, dict):
            raise ValueError(f"Profile {profile_id!r} guest must be a JSON object")
        guest = MachineGuest(
            cpus=_positive_int(guest_raw.get("cpus"), f"Profile {profile_id!r} guest.cpus"),
            memory_mb=_positive_int(
                guest_raw.get("memory_mb"), f"Profile {profile_id!r} guest.memory_mb"
            ),
        )
        persist_paths = _str_list(
            entry.get("persist_paths", []), f"Profile {profile_id!r} persist_paths"
        )
        families_raw = entry.get("families")
        if families_raw is None:
            families: tuple[str, ...] = ALL_FAMILIES
        else:
            families = _str_list(
                families_raw, f"Profile {profile_id!r} families", allow_empty=False
            )
            bad_families = set(families) - VALID_FAMILIES
            if bad_families:
                raise ValueError(
                    f"Profile {profile_id!r} has unknown families: {sorted(bad_families)}"
                )
        profiles[profile_id] = SandboxProfile(
            id=profile_id,
            features=feat_names,
            guest=guest,
            persist_paths=persist_paths,
            families=families,
        )
    return profiles


def _parse_os_versions(raw: Any) -> dict[str, OSVersion]:
    if not isinstance(raw, dict) or not raw:
        raise ValueError("os_versions.json must be a non-empty JSON object")
    versions: dict[str, OSVersion] = {}
    for version_id, entry in raw.items():
        if not isinstance(version_id, str) or not version_id.strip():
            raise ValueError("OS version ID must be a non-empty string")
        if not isinstance(entry, dict):
            raise ValueError(f"OS version {version_id!r} must be a JSON object")
        family = entry.get("family")
        if not isinstance(family, str) or family not in VALID_FAMILIES:
            raise ValueError(
                f"OS version {version_id!r} family must be one of {sorted(VALID_FAMILIES)}"
            )
        display_name = entry.get("display_name")
        if not isinstance(display_name, str) or not display_name.strip():
            raise ValueError(f"OS version {version_id!r} display_name must be a non-empty string")
        arches = _str_list(entry.get("arch"), f"OS version {version_id!r} arch", allow_empty=False)
        bad_arches = set(arches) - VALID_ARCHES
        if bad_arches:
            raise ValueError(
                f"OS version {version_id!r} has unsupported arch: {sorted(bad_arches)}"
            )
        status = entry.get("status")
        if not isinstance(status, str) or status not in VALID_OS_STATUSES:
            raise ValueError(
                f"OS version {version_id!r} status must be one of {sorted(VALID_OS_STATUSES)}"
            )
        supported_until_raw = entry.get("supported_until")
        if supported_until_raw is None:
            supported_until: date | None = None
        elif isinstance(supported_until_raw, str):
            try:
                supported_until = date.fromisoformat(supported_until_raw)
            except ValueError as exc:
                raise ValueError(
                    f"OS version {version_id!r} supported_until must be ISO YYYY-MM-DD"
                ) from exc
        else:
            raise ValueError(f"OS version {version_id!r} supported_until must be ISO date or null")

        agent_runtime = entry.get("agent_runtime")
        computer_use = entry.get("computer_use")
        if not isinstance(agent_runtime, bool) or not isinstance(computer_use, bool):
            raise ValueError(
                f"OS version {version_id!r} agent_runtime and computer_use must be booleans"
            )
        known_issues = _str_list(
            entry.get("known_issues", []), f"OS version {version_id!r} known_issues"
        )
        not_offered = entry.get("not_offered", False)
        if not isinstance(not_offered, bool):
            raise ValueError(f"OS version {version_id!r} not_offered must be a boolean")

        versions[version_id] = OSVersion(
            id=version_id,
            family=family,  # type: ignore[arg-type]
            display_name=display_name.strip(),
            arch=arches,  # type: ignore[arg-type]
            status=status,  # type: ignore[arg-type]
            supported_until=supported_until,
            agent_runtime=agent_runtime,
            computer_use=computer_use,
            known_issues=known_issues,
            not_offered=not_offered,
        )
    return versions


def _parse_offerings(
    offerings_dir: Path,
    os_versions: Mapping[str, OSVersion],
    profiles: Mapping[str, SandboxProfile],
    known_providers: Collection[str],
) -> tuple[dict[str, Offering], dict[str, tuple[Offering, ...]], dict[str, Any]]:
    if not offerings_dir.is_dir():
        raise FileNotFoundError(f"Missing catalog offerings directory: {offerings_dir}")
    all_offerings: dict[str, Offering] = {}
    by_provider: dict[str, tuple[Offering, ...]] = {}
    raw_by_file: dict[str, Any] = {}

    for file_path in sorted(offerings_dir.glob("*.json"), key=lambda p: p.name):
        provider = file_path.stem
        if provider not in known_providers:
            raise ValueError(
                f"Offerings file {file_path.name!r} references unknown provider {provider!r}"
            )
        raw = _load_json(file_path)
        raw_by_file[f"offerings/{file_path.name}"] = raw
        if not isinstance(raw, list):
            raise ValueError(f"offerings/{file_path.name} must be a JSON array")
        provider_rows: list[Offering] = []
        for idx, entry in enumerate(raw):
            label = f"offerings/{file_path.name}[{idx}]"
            if not isinstance(entry, dict):
                raise ValueError(f"{label} must be a JSON object")
            os_ver = entry.get("os_version")
            if not isinstance(os_ver, str) or os_ver not in os_versions:
                raise ValueError(f"{label} references unknown os_version {os_ver!r}")
            version_obj = os_versions[os_ver]

            arch = entry.get("arch")
            if not isinstance(arch, str) or arch not in VALID_ARCHES:
                raise ValueError(f"{label} arch must be one of {sorted(VALID_ARCHES)}")
            if arch not in version_obj.arch:
                raise ValueError(
                    f"{label} arch {arch!r} is not supported by os_version {os_ver!r} "
                    f"(allowed: {list(version_obj.arch)})"
                )

            offering_id = f"{provider}/{os_ver}/{arch}"
            if offering_id in all_offerings:
                raise ValueError(f"Duplicate offering ID: {offering_id!r}")

            status = entry.get("status")
            if not isinstance(status, str) or status not in VALID_OFFERING_STATUSES:
                raise ValueError(f"{label} status must be one of {sorted(VALID_OFFERING_STATUSES)}")
            if version_obj.status == "retired" and status == "enabled":
                raise ValueError(
                    f"{label} cannot enable offering {offering_id!r} for retired os_version {os_ver!r}"
                )

            api_version = entry.get("api_version")
            if api_version is not None and (
                not isinstance(api_version, str) or api_version not in VALID_API_VERSIONS
            ):
                raise ValueError(
                    f"{label} api_version must be one of {sorted(VALID_API_VERSIONS)} or null"
                )

            image_raw = entry.get("image")
            if not isinstance(image_raw, dict):
                raise ValueError(f"{label} image must be a JSON object")
            img_kind = image_raw.get("kind")
            if not isinstance(img_kind, str) or img_kind not in VALID_IMAGE_KINDS:
                raise ValueError(f"{label} image.kind must be one of {sorted(VALID_IMAGE_KINDS)}")
            img_ref = image_raw.get("ref")
            if not isinstance(img_ref, str) or not img_ref.strip():
                raise ValueError(f"{label} image.ref must be a non-empty string")
            fallback_sha = image_raw.get("fallback_sha256_setting")
            if fallback_sha is not None and (
                not isinstance(fallback_sha, str) or not fallback_sha.strip()
            ):
                raise ValueError(
                    f"{label} image.fallback_sha256_setting must be a non-empty string or null"
                )
            profile_refs_raw = image_raw.get("profile_refs", {})
            if not isinstance(profile_refs_raw, dict):
                raise ValueError(f"{label} image.profile_refs must be a JSON object")
            profile_refs: dict[str, str | None] = {}
            for p_key, p_ref in profile_refs_raw.items():
                if p_key not in profiles:
                    raise ValueError(
                        f"{label} image.profile_refs references unknown profile {p_key!r}"
                    )
                if p_ref is not None and (not isinstance(p_ref, str) or not p_ref.strip()):
                    raise ValueError(
                        f"{label} image.profile_refs[{p_key!r}] must be a non-empty string or null"
                    )
                profile_refs[p_key] = p_ref.strip() if isinstance(p_ref, str) else None

            regions = _str_list(entry.get("regions"), f"{label} regions", allow_empty=False)

            billing_raw = entry.get("billing")
            if not isinstance(billing_raw, dict):
                raise ValueError(f"{label} billing must be a JSON object")
            billing_unit = billing_raw.get("unit")
            if not isinstance(billing_unit, str) or billing_unit not in VALID_BILLING_UNITS:
                raise ValueError(
                    f"{label} billing.unit must be one of {sorted(VALID_BILLING_UNITS)}"
                )
            billing_price = billing_raw.get("price")
            if not isinstance(billing_price, dict):
                raise ValueError(f"{label} billing.price must be a JSON object")
            for p_name, p_val in billing_price.items():
                if p_val is not None and (
                    isinstance(p_val, bool) or not isinstance(p_val, int | float) or p_val < 0
                ):
                    raise ValueError(
                        f"{label} billing.price[{p_name!r}] must be a non-negative number or null"
                    )
            billing_minimum = billing_raw.get("minimum")
            if billing_minimum is not None and not isinstance(billing_minimum, dict):
                raise ValueError(f"{label} billing.minimum must be a JSON object or null")

            if "capabilities" in entry:
                raise ValueError(
                    f"{label} must not duplicate capabilities; runtime capabilities live exclusively "
                    "on each provider adapter's capabilities / capabilities_for"
                )

            offering = Offering(
                id=offering_id,
                provider=provider,
                os_version=os_ver,
                arch=arch,  # type: ignore[arg-type]
                image=OfferingImage(
                    kind=img_kind,  # type: ignore[arg-type]
                    ref=img_ref.strip(),
                    fallback_sha256_setting=fallback_sha.strip() if fallback_sha else None,
                    profile_refs=profile_refs,
                ),
                regions=regions,
                billing=OfferingBilling(
                    unit=billing_unit,  # type: ignore[arg-type]
                    price=dict(billing_price),
                    minimum=dict(billing_minimum) if billing_minimum is not None else None,
                ),
                status=status,  # type: ignore[arg-type]
                api_version=api_version,
            )
            all_offerings[offering_id] = offering
            provider_rows.append(offering)
        by_provider[provider] = tuple(provider_rows)

    return all_offerings, by_provider, raw_by_file


def _parse_placement(
    raw: Any,
    known_providers: Collection[str],
    offerings_by_provider: Mapping[str, tuple[Offering, ...]],
) -> dict[str, PlacementRule]:
    if not isinstance(raw, dict) or not raw:
        raise ValueError("placement.json must be a non-empty JSON object")
    rules: dict[str, PlacementRule] = {}
    for family, entry in raw.items():
        if family not in VALID_FAMILIES:
            raise ValueError(
                f"placement.json family {family!r} must be in {sorted(VALID_FAMILIES)}"
            )
        if not isinstance(entry, dict):
            raise ValueError(f"placement.json[{family!r}] must be a JSON object")
        providers = _str_list(
            entry.get("providers"), f"placement.json[{family!r}].providers", allow_empty=False
        )
        for prov in providers:
            if prov not in known_providers:
                raise ValueError(f"placement.json[{family!r}] references unknown provider {prov!r}")
            if prov not in offerings_by_provider:
                raise ValueError(
                    f"placement.json[{family!r}] provider {prov!r} has no offerings/{prov}.json"
                )
        prefer = entry.get("prefer", "listed_order")
        if not isinstance(prefer, str) or prefer not in VALID_PREFER_RULES:
            raise ValueError(
                f"placement.json[{family!r}].prefer must be one of {sorted(VALID_PREFER_RULES)}, "
                f"got {prefer!r}"
            )
        rules[family] = PlacementRule(
            family=family,  # type: ignore[arg-type]
            providers=providers,
            prefer=prefer,  # type: ignore[arg-type]
        )
    return rules


def _layer_platforms_in_dir(layers_dir: Path) -> frozenset[str]:
    if not layers_dir.is_dir():
        raise FileNotFoundError(f"Provisioning layers directory not found: {layers_dir}")
    covered: set[str] = set()
    for child in sorted(layers_dir.iterdir(), key=lambda p: p.name):
        if not child.is_dir():
            continue
        meta_path = child / "layer.json"
        if not meta_path.is_file():
            continue
        raw = json.loads(meta_path.read_text(encoding="utf-8"))
        platforms = raw.get("platforms")
        if platforms is None:
            covered.add("linux")
            continue
        if (
            not isinstance(platforms, list)
            or not platforms
            or any(
                not isinstance(item, str) or item.strip() not in VALID_FAMILIES
                for item in platforms
            )
        ):
            raise ValueError(
                f"Layer {child.name!r} platforms must be a non-empty list of {sorted(VALID_FAMILIES)}"
            )
        covered.update(item.strip() for item in platforms)
    return frozenset(covered)


def _compute_catalog_version(canonical_docs: Mapping[str, Any]) -> str:
    digest = hashlib.sha256()
    for rel_path in sorted(canonical_docs):
        digest.update(rel_path.encode("utf-8"))
        digest.update(b"\0")
        payload = json.dumps(canonical_docs[rel_path], sort_keys=True, separators=(",", ":"))
        digest.update(payload.encode("utf-8"))
        digest.update(b"\0")
    return f"sha256:{digest.hexdigest()}"


def load_catalog(
    catalog_dir: Path | None = None,
    *,
    layers_dir: Path | None = None,
    known_providers: Collection[str] | None = None,
    features: Mapping[str, SandboxFeature] | None = None,
) -> ComputerCatalog:
    """Load and cross-validate the full Cloud Computer catalog from JSON files."""
    root = (catalog_dir or CATALOG_DIR).resolve()
    active_features = features if features is not None else DEFAULT_FEATURES
    providers = frozenset(
        known_providers if known_providers is not None else REGISTERED_PROVIDERS.keys()
    )

    raw_profiles = _load_json(root / "profiles.json")
    raw_os_versions = _load_json(root / "os_versions.json")
    raw_placement = _load_json(root / "placement.json")

    profiles = _parse_profiles(raw_profiles, active_features)
    os_versions = _parse_os_versions(raw_os_versions)
    offerings, offerings_by_provider, raw_offerings = _parse_offerings(
        root / "offerings", os_versions, profiles, providers
    )
    placement = _parse_placement(raw_placement, providers, offerings_by_provider)

    # Cross-reference rule: every available OS version must have >=1 enabled offering
    # unless explicitly marked `not_offered: true`.
    enabled_versions = {item.os_version for item in offerings.values() if item.status == "enabled"}
    for version in os_versions.values():
        if (
            version.status == "available"
            and not version.not_offered
            and version.id not in enabled_versions
        ):
            raise ValueError(
                f"Available OS version {version.id!r} has no enabled offering "
                "(add an enabled offering or set not_offered: true)"
            )

    # Cross-reference rule: a computer can only be offered on an OS family whose guest
    # runtime exists. Reserved guest platforms (platforms/<family>.py) keep every
    # offering on that family disabled until the platform is marked available.
    for offering in offerings.values():
        if offering.status != "enabled":
            continue
        family = os_versions[offering.os_version].family
        guest = GUEST_PLATFORMS.get(family)
        if guest is None or not guest.available:
            reason = guest.reserved_reason if guest is not None else "no guest platform"
            raise ValueError(
                f"Offering {offering.id!r} is enabled on OS family {family!r}, whose guest "
                f"platform is not available ({reason}); disable it or finish "
                f"platforms/{family}.py first"
            )

    # Cross-reference rule: every active OS family has provisioning layer scripts.
    active_families = {
        version.family for version in os_versions.values() if version.status != "retired"
    } | set(placement)
    layer_root = (layers_dir or DEFAULT_LAYERS_DIR).resolve()
    covered_families = _layer_platforms_in_dir(layer_root)
    missing_layer_families = active_families - covered_families
    if missing_layer_families:
        raise ValueError(
            f"Active OS families lack provisioning layers: {sorted(missing_layer_families)}"
        )

    canonical_docs = {
        "profiles.json": raw_profiles,
        "os_versions.json": raw_os_versions,
        "placement.json": raw_placement,
        **raw_offerings,
    }
    catalog_version = _compute_catalog_version(canonical_docs)

    return ComputerCatalog(
        profiles=profiles,
        os_versions=os_versions,
        offerings=offerings,
        offerings_by_provider=offerings_by_provider,
        placement=placement,
        catalog_version=catalog_version,
    )


@lru_cache(maxsize=2)
def _cached_default_catalog() -> ComputerCatalog:
    return load_catalog()


def get_catalog() -> ComputerCatalog:
    """Return the validated process-wide Cloud Computer catalog."""
    return _cached_default_catalog()


def _resolved_v1_bundle_sha256() -> str:
    configured = (settings.CLOUD_AGENT_SPRITES_SHA256 or "").strip().lower()
    if configured:
        return configured
    if (
        not (settings.CLOUD_AGENT_SPRITES_BUNDLE or "").strip()
        and DEFAULT_BAKED_V1_BUNDLE_PATH.is_file()
        and DEFAULT_BAKED_V1_SHA256_PATH.is_file()
    ):
        digest = DEFAULT_BAKED_V1_SHA256_PATH.read_text(encoding="utf-8").strip().lower()
        if _SHA256_HEX_RE.fullmatch(digest):
            return digest
    return ""


def _sprites_v1_bundle_configured() -> bool:
    if (settings.CLOUD_AGENT_SPRITES_BUNDLE or "").strip() and (
        settings.CLOUD_AGENT_SPRITES_SHA256 or ""
    ).strip():
        return True
    return DEFAULT_BAKED_V1_BUNDLE_PATH.is_file() and DEFAULT_BAKED_V1_SHA256_PATH.is_file()


def _active_sprites_api_mode() -> str:
    raw = (getattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2") or "v2").strip().lower()
    return "v1" if raw == "v1" else "v2"


def _resolve_image_ref(ref: str, *, fallback_sha256_setting: str | None = None) -> str:
    if ref == "bundle:sprites_v1":
        digest = _resolved_v1_bundle_sha256()
        return f"sha256:{digest}" if digest else ""
    if ref.startswith("setting:"):
        attr = ref.removeprefix("setting:")
        raw = getattr(settings, attr, "")
        value = raw.strip() if isinstance(raw, str) else ""
        if value:
            return value
        if fallback_sha256_setting:
            fallback_raw = getattr(settings, fallback_sha256_setting, "")
            fallback = fallback_raw.strip() if isinstance(fallback_raw, str) else ""
            if fallback:
                return f"sha256:{fallback}"
        return ""
    return ref


def resolve_offering_image(
    offering: Offering,
    *,
    profile_id: str = BASE_PROFILE,
) -> str:
    """Resolve an offering's transitional or pinned image reference for ``profile_id``."""
    if profile_id in offering.image.profile_refs:
        override_ref = offering.image.profile_refs[profile_id]
        if override_ref is None:
            return ""
        return _resolve_image_ref(override_ref, fallback_sha256_setting=None)
    return _resolve_image_ref(
        offering.image.ref,
        fallback_sha256_setting=offering.image.fallback_sha256_setting,
    )


def offering_has_profile_image(offering: Offering, profile_id: str) -> bool:
    """True when ``offering`` has a configured image or bundle for ``profile_id``."""
    if profile_id in offering.image.profile_refs:
        override_ref = offering.image.profile_refs[profile_id]
        if override_ref is None:
            return False
        if override_ref == "bundle:sprites_v1":
            return _sprites_v1_bundle_configured()
        return bool(_resolve_image_ref(override_ref, fallback_sha256_setting=None))
    if offering.image.ref == "bundle:sprites_v1":
        return _sprites_v1_bundle_configured()
    return bool(
        _resolve_image_ref(
            offering.image.ref,
            fallback_sha256_setting=offering.image.fallback_sha256_setting,
        )
    )


def resolve_profile_artifact(
    profile_id: str,
    provider_name: str,
    *,
    api_version: str | None = None,
    catalog: ComputerCatalog | None = None,
) -> str:
    """Resolve the pinned artifact for ``(profile_id, provider_name)`` purely from the catalog."""
    cat = catalog if catalog is not None else get_catalog()
    effective_api = api_version
    if effective_api is None and provider_name == "sprites":
        effective_api = _active_sprites_api_mode()
    offering = cat.offering_for(provider_name, api_version=effective_api)
    if offering is None:
        if profile_id not in {BASE_PROFILE, PERSONAL_AGENT_PROFILE}:
            raise ValueError(f"Sandbox profile {profile_id} has no {provider_name} image")
        return ""
    artifact = resolve_offering_image(offering, profile_id=profile_id)
    if profile_id not in {BASE_PROFILE, PERSONAL_AGENT_PROFILE} and not artifact:
        raise ValueError(f"Sandbox profile {profile_id} has no {provider_name} image")
    return artifact
