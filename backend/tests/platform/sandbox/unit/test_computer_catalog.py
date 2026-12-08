"""Tests for the declarative JSON Cloud Computer catalog, validation rules, and image parity."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.config import settings
from src.platform.sandbox import (
    PROFILES,
    PROVIDERS,
    get_catalog,
    load_catalog,
    profile_artifact,
    resolve_profile_artifact,
    runtime_provider,
)
from src.platform.sandbox.providers.sprites.images import configured_artifact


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
        "sprites/ubuntu-26.04/x86_64",
        "sprites/debian-12/x86_64",
        "fly/debian-12/x86_64",
        "docker/debian-12/x86_64",
        "e2b/debian-12/x86_64",
    }
    assert cat.os_versions["ubuntu-26.04"].family == "linux"
    assert cat.os_versions["debian-12"].family == "linux"
    assert cat.placement["linux"].providers == ("sprites", "fly", "docker", "e2b")
    assert cat.placement["linux"].prefer == "listed_order"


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
    sprites_path = cat_dir / "offerings" / "sprites.json"
    sprites_rows = json.loads(sprites_path.read_text(encoding="utf-8"))
    sprites_rows[0]["status"] = "disabled"
    sprites_path.write_text(json.dumps(sprites_rows), encoding="utf-8")
    loaded = load_catalog(cat_dir)
    assert loaded.os_versions["ubuntu-26.04"].status == "retired"
    assert loaded.offerings["sprites/ubuntu-26.04/x86_64"].status == "disabled"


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
    versions["windows-11-24h2"] = {
        "family": "windows",
        "display_name": "Windows 11 24H2",
        "arch": ["x86_64"],
        "status": "available",
        "supported_until": None,
        "agent_runtime": True,
        "computer_use": True,
        "not_offered": True,
    }
    versions_path.write_text(json.dumps(versions), encoding="utf-8")
    with pytest.raises(ValueError, match="lack provisioning layers"):
        load_catalog(cat_dir2)


@pytest.mark.parametrize("profile_id", ["base", "desktop", "personal_agent"])
@pytest.mark.parametrize(
    ("provider_name", "sprites_mode"),
    [
        ("sprites", "v1"),
        ("sprites", "v2"),
        ("fly", "v2"),
        ("docker", "v2"),
        ("e2b", "v2"),
    ],
)
@pytest.mark.parametrize("configured", [True, False])
def test_catalog_image_resolution_matches_legacy_profile_and_provider_artifact(
    monkeypatch,
    tmp_path,
    profile_id,
    provider_name,
    sprites_mode,
    configured,
):
    sha_hex = "c" * 64
    bundle_file = tmp_path / "worker.tar.gz"
    bundle_file.write_bytes(b"bundle")

    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", sprites_mode)
    if configured:
        monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", "puppyone/worker:latest")
        monkeypatch.setattr(settings, "CLOUD_AGENT_DESKTOP_IMAGE", "puppyone/desktop:latest")
        monkeypatch.setattr(
            settings, "CLOUD_AGENT_FLY_IMAGE", "registry.fly.io/app@sha256:" + "1" * 64
        )
        monkeypatch.setattr(
            settings, "CLOUD_AGENT_FLY_DESKTOP_IMAGE", "registry.fly.io/desktop@sha256:" + "2" * 64
        )
        monkeypatch.setattr(settings, "CLOUD_AGENT_E2B_TEMPLATE", "tmpl-e2b-123")
        monkeypatch.setattr(
            settings, "CLOUD_AGENT_SPRITES_IMAGE", "ghcr.io/puppyone/sandbox@sha256:" + "3" * 64
        )
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_BUNDLE", str(bundle_file))
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", sha_hex)
    else:
        monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_DESKTOP_IMAGE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_IMAGE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_DESKTOP_IMAGE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_E2B_TEMPLATE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_BUNDLE", "")
        monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", "")

    provider = runtime_provider(provider_name)
    profile_obj = PROFILES[profile_id]

    try:
        expected = profile_artifact(profile_obj, provider)
        expected_error = None
    except ValueError as exc:
        expected = None
        expected_error = str(exc)

    if expected_error is not None:
        with pytest.raises(ValueError, match=expected_error):
            resolve_profile_artifact(profile_id, provider_name)
    else:
        actual = resolve_profile_artifact(profile_id, provider_name)
        assert actual == expected
        if provider_name == "sprites" and profile_id in {"base", "personal_agent"}:
            assert actual == configured_artifact(sprites_mode)


def test_sprites_v2_sha256_fallback_matches_configured_artifact(monkeypatch):
    sha_hex = "d" * 64
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", sha_hex)

    # base & personal_agent fall back to sha256:<hex>, matching configured_artifact("v2").
    assert resolve_profile_artifact("base", "sprites") == configured_artifact("v2")
    assert resolve_profile_artifact("personal_agent", "sprites") == f"sha256:{sha_hex}"
    # desktop profile does NOT fall back to sha256 when CLOUD_AGENT_SPRITES_IMAGE is empty.
    with pytest.raises(ValueError, match="Sandbox profile desktop has no sprites image"):
        resolve_profile_artifact("desktop", "sprites")
