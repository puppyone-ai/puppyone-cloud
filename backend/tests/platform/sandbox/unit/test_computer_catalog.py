"""Tests for the declarative JSON Cloud Computer catalog, validation rules, and 64fe1234 snapshot parity."""

from __future__ import annotations

import itertools
import json
from pathlib import Path

import pytest

from src.config import settings
from src.platform.sandbox import (
    PROFILES,
    PROVIDERS,
    default_provider,
    get_catalog,
    load_catalog,
    profile_artifact,
    project_provider,
    resolve_profile_artifact,
    runtime_provider,
    workspace_providers,
)
from src.platform.workspace.lifecycle import new_binding

PARITY_BASELINE_PATH = (
    Path(__file__).resolve().parents[1] / "fixtures" / "parity_baseline_64fe1234.json"
)


def _copy_catalog(dst: Path) -> Path:
    src = Path(__file__).resolve().parents[4] / "src" / "platform" / "sandbox" / "catalog"
    dst.mkdir(parents=True, exist_ok=True)
    (dst / "offerings").mkdir(exist_ok=True)
    for name in ("profiles.json", "os_versions.json", "placement.json"):
        (dst / name).write_bytes((src / name).read_bytes())
    for item in (src / "offerings").glob("*.json"):
        (dst / "offerings" / item.name).write_bytes(item.read_bytes())
    return dst


def test_real_catalog_loads_validates_and_matches_registered_providers():
    cat = get_catalog()
    assert cat.catalog_version.startswith("sha256:")
    assert len(cat.catalog_version) == len("sha256:") + 64
    assert load_catalog().catalog_version == cat.catalog_version

    assert set(cat.profiles) == {"base", "desktop", "personal_agent"}
    assert set(cat.os_versions) == {"ubuntu-26.04", "debian-12"}
    assert set(cat.offerings_by_provider) == set(PROVIDERS)
    assert set(cat.offerings) == {
        "sprites_v1/ubuntu-26.04/x86_64",
        "sprites_v2/debian-12/x86_64",
        "fly/debian-12/x86_64",
        "docker/debian-12/x86_64",
        "e2b/debian-12/x86_64",
    }
    assert cat.offerings["sprites_v1/ubuntu-26.04/x86_64"].regions == ("auto",)
    assert cat.os_versions["ubuntu-26.04"].family == "linux"
    assert cat.os_versions["debian-12"].family == "linux"
    assert cat.placement["linux"].providers == ("sprites_v2", "sprites_v1", "fly", "docker", "e2b")
    assert cat.placement["linux"].prefer == "listed_order"


def test_catalog_validation_rejects_capabilities_duplication_in_offerings(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "dup_caps")
    fly_path = cat_dir / "offerings" / "fly.json"
    rows = json.loads(fly_path.read_text(encoding="utf-8"))
    rows[0]["capabilities"] = {"topology": "host_and_agents"}
    fly_path.write_text(json.dumps(rows), encoding="utf-8")
    with pytest.raises(ValueError, match="must not duplicate capabilities"):
        load_catalog(cat_dir)


def test_catalog_validation_rejects_unknown_provider_and_os_version(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "unknown_provider")
    (cat_dir / "offerings" / "unknown.json").write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError, match="unknown provider"):
        load_catalog(cat_dir)

    cat_dir2 = _copy_catalog(tmp_path / "unknown_version")
    fly_path = cat_dir2 / "offerings" / "fly.json"
    rows = json.loads(fly_path.read_text(encoding="utf-8"))
    rows[0]["os_version"] = "nonexistent-os"
    fly_path.write_text(json.dumps(rows), encoding="utf-8")
    with pytest.raises(ValueError, match="unknown os_version"):
        load_catalog(cat_dir2)


def test_catalog_validation_rejects_arch_mismatch_and_duplicate_offering(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "bad_arch")
    fly_path = cat_dir / "offerings" / "fly.json"
    rows = json.loads(fly_path.read_text(encoding="utf-8"))
    rows[0]["arch"] = "arm64"
    fly_path.write_text(json.dumps(rows), encoding="utf-8")
    with pytest.raises(ValueError, match="is not supported by os_version"):
        load_catalog(cat_dir)

    cat_dir2 = _copy_catalog(tmp_path / "dup")
    fly_path2 = cat_dir2 / "offerings" / "fly.json"
    rows2 = json.loads(fly_path2.read_text(encoding="utf-8"))
    rows2.append(dict(rows2[0]))
    fly_path2.write_text(json.dumps(rows2), encoding="utf-8")
    with pytest.raises(ValueError, match="Duplicate offering ID"):
        load_catalog(cat_dir2)


def test_catalog_validation_rejects_enabled_offering_for_retired_version(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "retired_enabled")
    versions_path = cat_dir / "os_versions.json"
    versions = json.loads(versions_path.read_text(encoding="utf-8"))
    versions["ubuntu-26.04"]["status"] = "retired"
    versions_path.write_text(json.dumps(versions), encoding="utf-8")
    with pytest.raises(ValueError, match="retired os_version"):
        load_catalog(cat_dir)

    # Disabling the offering for the retired version allows the catalog to load.
    sprites_path = cat_dir / "offerings" / "sprites_v1.json"
    sprites_rows = json.loads(sprites_path.read_text(encoding="utf-8"))
    sprites_rows[0]["status"] = "disabled"
    sprites_path.write_text(json.dumps(sprites_rows), encoding="utf-8")
    loaded = load_catalog(cat_dir)
    assert loaded.os_versions["ubuntu-26.04"].status == "retired"
    assert loaded.offerings["sprites_v1/ubuntu-26.04/x86_64"].status == "disabled"


def test_catalog_validation_requires_offering_for_available_version_unless_not_offered(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "no_offering")
    versions_path = cat_dir / "os_versions.json"
    versions = json.loads(versions_path.read_text(encoding="utf-8"))
    versions["debian-13"] = {
        "family": "linux",
        "display_name": "Debian 13",
        "arch": ["x86_64"],
        "status": "available",
        "supported_until": None,
        "agent_runtime": True,
        "computer_use": True,
        "known_issues": [],
    }
    versions_path.write_text(json.dumps(versions), encoding="utf-8")
    with pytest.raises(ValueError, match="has no enabled offering"):
        load_catalog(cat_dir)

    # Explicit not_offered=true satisfies the rule.
    versions["debian-13"]["not_offered"] = True
    versions_path.write_text(json.dumps(versions), encoding="utf-8")
    loaded = load_catalog(cat_dir)
    assert loaded.os_versions["debian-13"].not_offered is True


def test_catalog_validation_rejects_invalid_prefer_rule_and_missing_family_layers(tmp_path):
    cat_dir = _copy_catalog(tmp_path / "bad_prefer")
    placement_path = cat_dir / "placement.json"
    placement = json.loads(placement_path.read_text(encoding="utf-8"))
    placement["linux"]["prefer"] = "custom_expression()"
    placement_path.write_text(json.dumps(placement), encoding="utf-8")
    with pytest.raises(ValueError, match="prefer must be one of"):
        load_catalog(cat_dir)

    cat_dir2 = _copy_catalog(tmp_path / "missing_layers")
    versions_path = cat_dir2 / "os_versions.json"
    versions = json.loads(versions_path.read_text(encoding="utf-8"))
    versions["macos-15"] = {
        "family": "macos",
        "display_name": "macOS 15",
        "arch": ["arm64"],
        "status": "available",
        "supported_until": None,
        "agent_runtime": True,
        "computer_use": True,
        "not_offered": True,
    }
    versions_path.write_text(json.dumps(versions), encoding="utf-8")
    with pytest.raises(ValueError, match="lack provisioning layers"):
        load_catalog(cat_dir2)


def test_selection_and_image_resolution_match_64fe1234_baseline_snapshot(monkeypatch, tmp_path):
    """Keep the 84 legacy scenarios and explicitly account for the split and fixed affinity."""
    baseline = json.loads(PARITY_BASELINE_PATH.read_text(encoding="utf-8"))
    assert len(baseline) == 84

    bundle = tmp_path / "worker.tar.gz"
    bundle.write_bytes(b"bundle")
    images_set = {
        "CLOUD_AGENT_IMAGE": "puppyone/worker:latest",
        "CLOUD_AGENT_DESKTOP_IMAGE": "puppyone/desktop:latest",
        "CLOUD_AGENT_FLY_IMAGE": "registry.fly.io/app@sha256:" + "1" * 64,
        "CLOUD_AGENT_FLY_DESKTOP_IMAGE": "registry.fly.io/desktop@sha256:" + "2" * 64,
        "CLOUD_AGENT_E2B_TEMPLATE": "tmpl-e2b-123",
        "CLOUD_AGENT_SPRITES_IMAGE": "ghcr.io/puppyone/sandbox@sha256:" + "3" * 64,
        "CLOUD_AGENT_SPRITES_BUNDLE": str(bundle),
        "CLOUD_AGENT_SPRITES_SHA256": "c" * 64,
    }
    images_empty = {k: "" for k in images_set}
    images_empty["CLOUD_AGENT_IMAGE"] = "puppyone-cloud-agent:workspace-v3"

    hosts = {
        "none": None,
        "fly_host": {
            "state": "running",
            "binding": {
                "provider": "fly",
                "profile": "base",
                "artifact": "registry.fly.io/app@sha256:" + "1" * 64,
            },
        },
        "sprites_v1_host": {
            "state": "running",
            "binding": {
                "provider": "sprites",
                "profile": "desktop",
                "artifact": "sha256:" + "c" * 64,
                "api_version": "v1",
            },
            "resource": {"provider": "sprites", "api_version": "v1"},
        },
        "sprites_v2_host": {
            "state": "running",
            "binding": {
                "provider": "sprites",
                "profile": "base",
                "artifact": "ghcr.io/puppyone/sandbox@sha256:" + "3" * 64,
            },
            "resource": {"provider": "sprites", "api_version": "v2"},
        },
        "retired_host": {
            "state": "retired",
            "binding": {"provider": "fly", "profile": "base", "artifact": "x"},
        },
    }
    rows = {
        "project_host": {"is_default": True},
        "personal_agent": {"workbench_kind": "personal_agent"},
        "external_agent": {"is_default": True, "agent_registration_id": "a1"},
        "plain": {},
        "plain_desktop_setting": {"sandbox_settings": {"desktop": True}},
    }

    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "base")
    monkeypatch.setattr(settings, "E2B_API_KEY", "")
    cat_version = get_catalog().catalog_version

    def _capture(fn):
        try:
            return fn()
        except Exception as exc:
            return f"ERR {type(exc).__name__}: {exc}"

    actual: dict[str, dict] = {}
    for default, mode, images, existing, app_env in itertools.product(
        ["sprites", "fly", "docker", "e2b"],
        ["v1", "v2"],
        ["set", "empty"],
        ["", "fly", "fly,sprites"],
        ["development", "staging"],
    ):
        if app_env == "staging" and default == "docker":
            continue
        for key, value in (images_set if images == "set" else images_empty).items():
            monkeypatch.setattr(settings, key, value)
        monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", default)
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", mode)
        monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", existing)
        monkeypatch.setattr(settings, "APP_ENV", app_env)

        scenario = f"{default}|{mode}|{images}|{existing}|{app_env}"
        expected = dict(baseline[scenario])
        active = f"sprites_{mode}" if default == "sprites" else default
        expected["default_provider"] = active
        expected["workspace_providers"] = [
            f"sprites_{mode}" if p == "sprites" else p for p in expected["workspace_providers"]
        ]
        for label in hosts:
            owner = {"sprites_v1_host": "sprites_v1", "sprites_v2_host": "sprites_v2",
                     "fly_host": "fly"}.get(label, active)
            expected[f"project_provider[{label}]"] = owner
            for kind in rows:
                key = f"new_binding[{kind},{label}]"
                if label == "retired_host":
                    expected[key] = expected[f"new_binding[{kind},none]"]
                if owner not in {"sprites_v1", "sprites_v2"}:
                    continue
                profile = "personal_agent" if kind == "personal_agent" else (
                    "desktop" if kind == "project_host" and owner == "sprites_v1" else "base")
                if images == "empty":
                    expected[key] = f"ERR ValueError: No artifact configured for {owner}/{profile}"
                else:
                    expected[key] = {"provider": owner, "profile": profile,
                        "api_version": owner[-2:], "artifact": "sha256:" + "c" * 64 if owner == "sprites_v1"
                        else images_set["CLOUD_AGENT_SPRITES_IMAGE"]}

        res: dict = {}

        res["default_provider"] = _capture(default_provider)
        res["workspace_providers"] = _capture(lambda: list(workspace_providers()))
        for host_name, host_row in hosts.items():
            res[f"project_provider[{host_name}]"] = _capture(lambda h=host_row: project_provider(h))

        for profile_id in ("base", "desktop", "personal_agent"):
            for provider_name in ("sprites", "fly", "docker", "e2b"):
                entry_key = f"profile_artifact[{profile_id},{provider_name}]"
                res[entry_key] = _capture(
                    lambda pid=profile_id, pn=provider_name: profile_artifact(
                        PROFILES[pid], runtime_provider(pn), pn
                    )
                )
                # Direct catalog resolution must ALSO match the 64fe1234 baseline snapshot.
                catalog_resolved = _capture(
                    lambda pid=profile_id, pn=provider_name: resolve_profile_artifact(pid, pn)
                )
                assert catalog_resolved == expected[entry_key], (
                    f"{scenario} {entry_key} resolve_profile_artifact mismatch"
                )

        for (row_name, row_val), (host_name, host_row) in itertools.product(
            rows.items(), hosts.items()
        ):

            def _nb(r=row_val, h=host_row, d=default):
                binding = new_binding(
                    runtime_provider(d), dict(r), host_row=h, providers=runtime_provider
                )
                # Every new binding carries all 5 additive catalog metadata fields.
                assert binding["platform"] == "linux"
                assert binding["arch"] == "x86_64"
                assert binding["os_version"] in {"ubuntu-26.04", "debian-12"}
                assert binding["offering"] == (
                    f"{binding['provider']}/{binding['os_version']}/{binding['arch']}"
                )
                assert binding["catalog_version"] == cat_version
                return {
                    k: binding[k]
                    for k in sorted(binding)
                    if k in ("provider", "profile", "artifact", "api_version")
                }

            res[f"new_binding[{row_name},{host_name}]"] = _capture(_nb)

        actual[scenario] = res
        assert res == expected, f"Baseline parity drift in scenario {scenario}"

    assert set(actual) == set(baseline)


def test_sprites_v2_never_falls_back_to_a_bundle(monkeypatch):
    sha_hex = "d" * 64
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", sha_hex)

    # V1 bundle digests cannot identify a V2 OCI image.
    assert resolve_profile_artifact("base", "sprites") == ""
    assert resolve_profile_artifact("personal_agent", "sprites") == ""
    # desktop profile does NOT fall back to sha256 when CLOUD_AGENT_SPRITES_IMAGE is empty.
    with pytest.raises(ValueError, match="Sandbox profile desktop has no sprites image"):
        resolve_profile_artifact("desktop", "sprites")
