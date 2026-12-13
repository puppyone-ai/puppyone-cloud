"""Declarative provisioning layer catalog, validation, topological ordering, and plan builder.

Reads ``backend/agent-worker/layers/*/layer.json`` and pairs it with existing
``sandbox.catalog`` Profiles and Features. Pure data plus pure functions: never
imports Workspace, Access, Agent, or entitlement modules.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

from .. import catalog
from ..platforms import GUEST_PLATFORMS, LEGACY_PLATFORM

DEFAULT_LAYERS_DIR = Path(__file__).resolve().parents[4] / "agent-worker" / "layers"
VALID_WHEN = frozenset({"create", "background", "on_demand"})
VALID_PLATFORMS = frozenset(GUEST_PLATFORMS)
DEFAULT_LAYER_PLATFORMS = (LEGACY_PLATFORM,)
# Hashed files of a Linux-only layer; other layers add their platforms' scripts.
HASHED_LAYER_FILES = ("layer.json", *GUEST_PLATFORMS[LEGACY_PLATFORM].layer_scripts.files)


def layer_script_files(platforms: Iterable[str]) -> tuple[str, ...]:
    """Script files a layer must ship for ``platforms``, in canonical platform order.

    Each guest platform names its own install/check scripts (``install.sh`` on
    Linux and macOS, ``install.ps1`` on Windows); shared names are listed once.
    Must stay identical to ``platformScriptFiles`` in ``agent-worker/layers/lock.mjs``.
    """
    declared = set(platforms)
    files: list[str] = []
    for family, platform in GUEST_PLATFORMS.items():
        if family in declared:
            for name in platform.layer_scripts.files:
                if name not in files:
                    files.append(name)
    return tuple(files)


def layer_hashed_files(platforms: Iterable[str]) -> tuple[str, ...]:
    """Files whose bytes make up a layer's lock hash (``layer.json`` first)."""
    return ("layer.json", *layer_script_files(platforms))


@dataclass(frozen=True)
class ProvisioningLayer:
    id: str
    version: int
    needs: tuple[str, ...]
    feature: str | None
    when: str
    network: tuple[str, ...]
    timeout_seconds: int
    platforms: tuple[str, ...] = DEFAULT_LAYER_PLATFORMS


def _validate_positive_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{label} must be a positive integer")
    return value


def _validate_layer_dict(folder_name: str, raw: Any) -> ProvisioningLayer:
    if not isinstance(raw, dict):
        raise ValueError(f"Layer {folder_name!r} metadata must be a JSON object")
    layer_id = raw.get("id")
    if not isinstance(layer_id, str) or layer_id != folder_name:
        raise ValueError(f"Layer id {layer_id!r} must match folder name {folder_name!r}")
    version = _validate_positive_int(raw.get("version"), f"Layer {layer_id!r} version")

    needs_raw = raw.get("needs")
    if not isinstance(needs_raw, list) or any(
        not isinstance(dep, str) or not dep.strip() for dep in needs_raw
    ):
        raise ValueError(f"Layer {layer_id!r} needs must be a list of non-empty strings")

    feature = raw.get("feature")
    if feature is not None and (not isinstance(feature, str) or feature not in catalog.FEATURES):
        raise ValueError(f"Layer {layer_id!r} references unknown feature {feature!r}")

    when = raw.get("when")
    if not isinstance(when, str) or when not in VALID_WHEN:
        raise ValueError(
            f"Layer {layer_id!r} when must be one of {sorted(VALID_WHEN)}, got {when!r}"
        )

    network_raw = raw.get("network")
    if not isinstance(network_raw, list) or any(
        not isinstance(domain, str) or not domain.strip() for domain in network_raw
    ):
        raise ValueError(f"Layer {layer_id!r} network must be a list of domain strings")

    timeout_seconds = _validate_positive_int(
        raw.get("timeout_seconds"),
        f"Layer {layer_id!r} timeout_seconds",
    )

    platforms_raw = raw.get("platforms")
    if platforms_raw is None:
        platforms: tuple[str, ...] = DEFAULT_LAYER_PLATFORMS
    else:
        if (
            not isinstance(platforms_raw, list)
            or not platforms_raw
            or any(
                not isinstance(item, str) or item.strip() not in VALID_PLATFORMS
                for item in platforms_raw
            )
        ):
            raise ValueError(
                f"Layer {layer_id!r} platforms must be a non-empty list of {sorted(VALID_PLATFORMS)}"
            )
        platforms = tuple(dict.fromkeys(item.strip() for item in platforms_raw))

    return ProvisioningLayer(
        id=layer_id,
        version=version,
        needs=tuple(needs_raw),
        feature=feature,
        when=when,
        network=tuple(d.strip() for d in network_raw),
        timeout_seconds=timeout_seconds,
        platforms=platforms,
    )


def _check_graph(layers: Mapping[str, ProvisioningLayer]) -> None:
    for layer in layers.values():
        for dep in layer.needs:
            if dep not in layers:
                raise ValueError(f"Layer {layer.id!r} depends on unknown layer {dep!r}")
    order(sorted(layers), layers=layers)


@lru_cache(maxsize=4)
def _load_layers_cached(layers_dir_str: str) -> dict[str, ProvisioningLayer]:
    root = Path(layers_dir_str)
    if not root.is_dir():
        raise FileNotFoundError(f"Provisioning layers directory not found: {root}")
    layers: dict[str, ProvisioningLayer] = {}
    for child in sorted(root.iterdir(), key=lambda p: p.name):
        if not child.is_dir():
            continue
        meta_path = child / "layer.json"
        if not meta_path.is_file():
            continue
        raw = json.loads(meta_path.read_text(encoding="utf-8"))
        layer = _validate_layer_dict(child.name, raw)
        layers[layer.id] = layer
    if not layers:
        raise ValueError(f"No provisioning layers found in {root}")
    _check_graph(layers)
    return layers


def load_layers(layers_dir: Path | None = None) -> dict[str, ProvisioningLayer]:
    """Load and validate all ``layer.json`` manifests from ``layers_dir``."""
    target = (layers_dir or DEFAULT_LAYERS_DIR).resolve()
    return dict(_load_layers_cached(str(target)))


def layers_for_platform(
    platform: str,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> dict[str, ProvisioningLayer]:
    """Return provisioning layers applicable to ``platform``."""
    registry = layers if layers is not None else load_layers()
    return {layer_id: layer for layer_id, layer in registry.items() if platform in layer.platforms}


def layers_for_feature(
    platform: str,
    feature: str,
    *,
    when: str | None = None,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> dict[str, ProvisioningLayer]:
    """Return provisioning layers on ``platform`` providing ``feature`` (optionally filtered by ``when``)."""
    scoped = layers_for_platform(platform, layers=layers)
    return {
        layer_id: layer
        for layer_id, layer in scoped.items()
        if layer.feature == feature and (when is None or layer.when == when)
    }


def feature_layer_ids(
    platform: str,
    feature: str,
    *,
    when: str | None = None,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> tuple[str, ...]:
    """Return topologically ordered layer IDs on ``platform`` for ``feature``."""
    scoped = layers_for_platform(platform, layers=layers)
    matching = [
        layer_id
        for layer_id, layer in scoped.items()
        if layer.feature == feature and (when is None or layer.when == when)
    ]
    if not matching:
        return ()
    ordered = order(matching, layers=scoped)
    selected = set(matching)
    return tuple(layer_id for layer_id in ordered if layer_id in selected)


def desktop_layer_id(
    platform: str = LEGACY_PLATFORM,
    *,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> str | None:
    """Return the background desktop layer ID for ``platform`` (e.g. ``desktop`` or ``windows-desktop``)."""
    ids = feature_layer_ids(platform, "desktop", when="background", layers=layers)
    return ids[-1] if ids else None


def supported_layer_platforms(layers_dir: Path | None = None) -> frozenset[str]:
    """Return all OS families covered by at least one validated provisioning layer."""
    registry = load_layers(layers_dir)
    return frozenset(platform for layer in registry.values() for platform in layer.platforms)


def order(
    ids: Iterable[str],
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> list[str]:
    """Return ``ids`` and their transitive ``needs`` dependencies in topological order."""
    registry = layers if layers is not None else load_layers()
    visiting: set[str] = set()
    visited: set[str] = set()
    ordered: list[str] = []

    def visit(layer_id: str) -> None:
        if layer_id not in registry:
            raise ValueError(f"Unknown provisioning layer: {layer_id}")
        if layer_id in visited:
            return
        if layer_id in visiting:
            raise ValueError(f"Provisioning layer dependency cycle involving {layer_id!r}")
        visiting.add(layer_id)
        for dep in registry[layer_id].needs:
            visit(dep)
        visiting.remove(layer_id)
        visited.add(layer_id)
        ordered.append(layer_id)

    for item in ids:
        visit(item)
    return ordered


def _utc_iso(now: datetime | None = None) -> str:
    current = (now or datetime.now(UTC)).astimezone(UTC)
    return current.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def plan(
    profile: catalog.SandboxProfile,
    entitled: Callable[[str], bool] | None = None,
    *,
    platform: str = LEGACY_PLATFORM,
    layers: Mapping[str, ProvisioningLayer] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Generate the per-computer ``plan.json`` payload from ``catalog`` and entitlement callback.

    Rules (architecture §5.3):
    - Only layers targeting ``platform`` are included (default ``"linux"`` preserves
      byte-for-byte Linux compatibility).
    - ``feature=None`` layers are always allowed.
    - ``when="create"`` layers are allowed whenever the Profile includes the Feature
      (and it is not disabled by deployment switch), regardless of entitlement, so
      Agents always have the CLI wrapper to receive a clear ``not_enabled`` response.
    - ``background`` / ``on_demand`` layers require entitlement; if ``entitled is None``
      (e.g., during provider allocation before workspace entitlement evaluation),
      they are marked ``allowed=False, reason="pending"``.
    """
    registry = layers if layers is not None else layers_for_platform(platform)
    resolved = {item["id"]: item for item in catalog.resolve_features(profile, None, entitled)}
    entries: dict[str, dict[str, Any]] = {}

    for layer_id in sorted(registry):
        layer = registry[layer_id]
        if layer.feature is None:
            entries[layer_id] = {"version": layer.version, "allowed": True, "reason": None}
            continue

        feat = resolved.get(layer.feature)
        if feat is None or not feat["installed"]:
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": "not_installed",
            }
            continue

        if feat["reason"] == "disabled":
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": "disabled",
            }
            continue

        if layer.when == "create":
            entries[layer_id] = {"version": layer.version, "allowed": True, "reason": None}
            continue

        if entitled is None:
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": "pending",
            }
            continue

        if not feat["enabled"]:
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": feat["reason"],
            }
            continue

        entries[layer_id] = {"version": layer.version, "allowed": True, "reason": None}

    return {"written_at": _utc_iso(now), "layers": entries}


def initial_plan_for_features(
    features: Collection[str],
    *,
    platform: str = LEGACY_PLATFORM,
    layers: Mapping[str, ProvisioningLayer] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build allocation-time ``plan.json`` from resolved ``host.sandbox_features``.

    Used by providers (which never import ``catalog`` or entitlement logic):
    create-time layers matching ``features`` are allowed immediately, while
    background / on-demand feature layers are marked ``reason="pending"`` until
    the workspace layer evaluates entitlements after first ready.
    """
    registry = layers if layers is not None else layers_for_platform(platform)
    feature_set = set(features or ())
    entries: dict[str, dict[str, Any]] = {}

    for layer_id in sorted(registry):
        layer = registry[layer_id]
        if layer.feature is None:
            entries[layer_id] = {"version": layer.version, "allowed": True, "reason": None}
        elif layer.feature not in feature_set:
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": "not_installed",
            }
        elif layer.when == "create":
            entries[layer_id] = {"version": layer.version, "allowed": True, "reason": None}
        else:
            entries[layer_id] = {
                "version": layer.version,
                "allowed": False,
                "reason": "pending",
            }

    return {"written_at": _utc_iso(now), "layers": entries}


def create_layer_ids(
    plan_payload: Mapping[str, Any],
    *,
    platform: str = LEGACY_PLATFORM,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> list[str]:
    """Topologically ordered ``when="create"`` layer IDs allowed by ``plan_payload``."""
    registry = layers if layers is not None else layers_for_platform(platform)
    planned = plan_payload.get("layers") or {}
    selected = [
        layer_id
        for layer_id, layer in registry.items()
        if layer.when == "create" and bool((planned.get(layer_id) or {}).get("allowed"))
    ]
    return order(selected, layers=registry)


def background_layer_ids(
    plan_payload: Mapping[str, Any],
    *,
    platform: str = LEGACY_PLATFORM,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> list[str]:
    """Topologically ordered ``when="background"`` layer IDs allowed by ``plan_payload``."""
    registry = layers if layers is not None else layers_for_platform(platform)
    planned = plan_payload.get("layers") or {}
    selected = [
        layer_id
        for layer_id, layer in registry.items()
        if layer.when == "background" and bool((planned.get(layer_id) or {}).get("allowed"))
    ]
    return [
        layer_id
        for layer_id in order(selected, layers=registry)
        if registry[layer_id].when == "background"
    ]


def required_network_domains(
    ids: Iterable[str],
    *,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> tuple[str, ...]:
    """Deduplicated union of ``network`` domains across ``order(ids)``."""
    registry = layers if layers is not None else load_layers()
    domains: list[str] = []
    for layer_id in order(ids, layers=registry):
        for domain in registry[layer_id].network:
            if domain not in domains:
                domains.append(domain)
    return tuple(domains)


def hash_layer_dir(layer_dir: Path, platforms: Iterable[str] | None = None) -> str:
    """Compute the canonical SHA-256 content hash matching ``layers/lock.mjs``.

    ``platforms`` defaults to the layer's own ``layer.json`` declaration, so a
    Linux-only layer hashes exactly ``layer.json``, ``install.sh``, ``check.sh``.
    """
    if platforms is None:
        raw = json.loads((layer_dir / "layer.json").read_text(encoding="utf-8"))
        declared = raw.get("platforms") if isinstance(raw, dict) else None
        platforms = declared if isinstance(declared, list) and declared else DEFAULT_LAYER_PLATFORMS
    digest = hashlib.sha256()
    for name in layer_hashed_files(platforms):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update((layer_dir / name).read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def verify_versions_lock(layers_dir: Path | None = None) -> None:
    """Verify ``versions.lock.json`` matches every layer's current version and script hash."""
    root = (layers_dir or DEFAULT_LAYERS_DIR).resolve()
    lock_path = root / "versions.lock.json"
    if not lock_path.is_file():
        raise ValueError(f"Missing layer lockfile: {lock_path}")
    locked = json.loads(lock_path.read_text(encoding="utf-8"))
    layers = load_layers(root)
    if set(locked) != set(layers):
        raise ValueError(
            f"versions.lock.json keys {sorted(locked)} differ from layers {sorted(layers)}"
        )
    for layer_id, layer in layers.items():
        # Scripts are checked here, not in load_layers: the API image ships only
        # layer.json and versions.lock.json (see backend/.dockerignore).
        for name in layer_script_files(layer.platforms):
            if not (root / layer_id / name).is_file():
                raise ValueError(
                    f"Layer {layer_id!r} declares platforms {list(layer.platforms)} but lacks {name}"
                )
        entry = locked.get(layer_id)
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid lock entry for layer {layer_id!r}")
        actual_sha = hash_layer_dir(root / layer_id, layer.platforms)
        if entry.get("sha256") != actual_sha:
            raise ValueError(
                f"Layer {layer_id!r} files changed without bumping version & running `node layers/lock.mjs`"
            )
        if entry.get("version") != layer.version:
            raise ValueError(
                f"Layer {layer_id!r} lock version {entry.get('version')} != layer.json version {layer.version}"
            )
