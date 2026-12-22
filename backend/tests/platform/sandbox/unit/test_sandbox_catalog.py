"""Sandbox Profiles and Features are one registry, read by every layer.

A Profile is a machine shape (image per provider, compute, Features); a Feature
is an optional capability the client may offer. The owner's ``desktop`` choice
selects the Profile of the next computer; bindings written before Profiles
behave as ``base``; runtime toggles such as ``screen_stream`` withdraw access
without changing what the machine runs. The image-side declaration in
agent-worker/sandbox-profiles.json must agree with the catalog.
"""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from src.config import settings
from src.platform.access.adapters.api.workbench_router import public_sandbox
from src.platform.sandbox import (
    FEATURES,
    PROFILES,
    binding_profile,
    enabled_features,
    get_catalog,
    profile_artifact,
    resolve_features,
    settings_profile,
    validate_settings,
)
from src.platform.workspace.lifecycle import new_binding

IMAGE_PROFILES = Path(__file__).resolve().parents[4] / "agent-worker" / "sandbox-profiles.json"
DIGEST = "registry.fly.io/app@sha256:" + "a" * 64


@pytest.fixture(autouse=True)
def neutral_policy(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", DIGEST)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "base")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES", "")


def provider(name="sprites_v2"):
    return SimpleNamespace(name=name, artifact=Mock(return_value="base-image"))


def reasons(items):
    return {item["id"]: item["reason"] for item in items}


def test_profiles_and_dependencies_name_only_registered_features():
    for item in PROFILES.values():
        assert set(item.features) <= set(FEATURES), item.id
    for feature in FEATURES.values():
        assert set(feature.requires) <= set(FEATURES), feature.id


def test_image_declaration_matches_the_catalog():
    declared = json.loads(IMAGE_PROFILES.read_text())
    assert set(declared) == set(PROFILES)
    for name, item in PROFILES.items():
        expected = [FEATURES[feature].runtime_capability for feature in item.features]
        assert declared[name]["capabilities"] == expected, name


def test_bindings_without_a_profile_are_base():
    assert binding_profile({"provider": "sprites_v2", "artifact": "x"}).id == "base"
    assert binding_profile(None).id == "base"
    with pytest.raises(ValueError):
        binding_profile({"profile": "unknown"})


def test_unified_profile_applies_to_all_new_computers(monkeypatch):
    assert settings_profile({}).id == "base"
    assert settings_profile({"desktop": True}).id == "base"
    assert settings_profile({"desktop": False}).id == "base"
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "desktop")
    assert settings_profile(None).id == "desktop"
    assert settings_profile({"desktop": False}).id == "desktop"


def test_settings_are_a_closed_set_of_booleans():
    assert validate_settings({"desktop": True, "screen_stream": False}) == {
        "desktop": True,
        "screen_stream": False,
    }
    for invalid in ({"browser": True}, {"desktop": "yes"}, ["desktop"]):
        with pytest.raises(ValueError):
            validate_settings(invalid)


def test_new_binding_uses_the_unified_profile(monkeypatch):
    cat_ver = get_catalog().catalog_version
    sprite_meta = {
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": cat_ver,
    }
    assert new_binding(provider()) == {
        "provider": "sprites_v2",
        "profile": "base",
        "artifact": DIGEST,
        **sprite_meta,
    }
    assert new_binding(provider(), {"sandbox_settings": {"desktop": True}}) == {
        "provider": "sprites_v2",
        "profile": "base",
        "artifact": DIGEST,
        **sprite_meta,
    }
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "desktop")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", DIGEST)
    chosen = new_binding(provider(), {"sandbox_settings": {"desktop": True}})
    assert chosen == {"provider": "sprites_v2", "profile": "desktop", "artifact": DIGEST, **sprite_meta}


def test_desktop_profile_fails_closed_without_its_image(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "desktop")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "")
    with pytest.raises(ValueError):
        new_binding(provider(), {"sandbox_settings": {"desktop": True}})
    with pytest.raises(ValueError):
        profile_artifact(PROFILES["desktop"], provider("sprites"))
    assert PROFILES["base"].guest.as_dict() == {"cpus": 2, "memory_mb": 2048}
    assert PROFILES["desktop"].guest.as_dict() == {"cpus": 2, "memory_mb": 2048}


def test_host_base_is_headless_and_personal_agent_ships_screen_features():
    assert reasons(resolve_features(PROFILES["base"])) == {
        "desktop": "not_installed",
        "screen_stream": "not_installed",
        "browser": "not_installed",
        "puppyone_host": None,
    }
    # Headless, but it carries the PuppyOne Host (ADR-025 decision A).
    assert enabled_features(PROFILES["base"]) == ("puppyone_host",)
    assert PROFILES["base"].persist_paths == ()

    assert reasons(resolve_features(PROFILES["personal_agent"])) == {
        "desktop": None,
        "screen_stream": None,
        "browser": None,
        "puppyone_host": None,
    }
    assert enabled_features(PROFILES["personal_agent"]) == (
        "desktop", "screen_stream", "browser", "puppyone_host")
    assert PROFILES["personal_agent"].persist_paths == ("/home/node",)
    denied = resolve_features(PROFILES["personal_agent"], entitled=lambda key: False)
    assert reasons(denied) == {
        "desktop": "not_entitled",
        "screen_stream": "requires",
        "browser": "requires",
        "puppyone_host": None,
    }
    # The Host is no plan feature: it stays.
    assert enabled_features(PROFILES["personal_agent"], entitled=lambda key: False) == (
        "puppyone_host",)

    # Project Host VM always pins headless `base`, even if desktop setting is toggled.
    sprite_meta = {
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": get_catalog().catalog_version,
    }
    assert new_binding(
        provider(),
        {"is_default": True, "workbench_kind": "project_host", "sandbox_settings": {"desktop": True}},
    ) == {"provider": "sprites_v2", "profile": "base", "artifact": DIGEST, **sprite_meta}
    assert new_binding(
        provider(), {"is_default": False, "workbench_kind": "personal_agent"}
    ) == {"provider": "sprites_v2", "profile": "personal_agent", "artifact": DIGEST, **sprite_meta}


def test_owner_toggle_withdraws_the_stream_but_not_the_machine_service():
    desktop = PROFILES["desktop"]
    resolved = resolve_features(desktop, {"screen_stream": False})
    assert reasons(resolved) == {"desktop": None, "screen_stream": "user_disabled", "browser": None,
                                 "puppyone_host": None}
    stream = next(item for item in resolved if item["id"] == "screen_stream")
    assert stream["surface"] == "screen" and stream["transport"] == "vnc"
    assert enabled_features(desktop) == ("desktop", "screen_stream", "browser", "puppyone_host")


def test_deployment_switch_and_dependencies(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", " desktop ,")
    desktop = PROFILES["desktop"]
    assert reasons(resolve_features(desktop)) == {
        "desktop": "disabled",
        "screen_stream": "requires",
        "browser": "requires",
        "puppyone_host": None,
    }
    assert enabled_features(desktop) == ("puppyone_host",)


def test_entitlement_policy_is_supplied_by_the_caller(monkeypatch):
    monkeypatch.setattr(
        "src.platform.sandbox.catalog.FEATURES",
        {
            **FEATURES,
            "desktop": FEATURES["desktop"].__class__("desktop", "desktop", entitlement="plan"),
        },
    )
    denied = resolve_features(PROFILES["desktop"], entitled=lambda key: False)
    assert reasons(denied)["desktop"] == "not_entitled"
    assert reasons(denied)["screen_stream"] == "requires"


def test_client_view_reports_personal_agent_screen_profile_and_entitlement(monkeypatch):
    unbound = public_sandbox({"state": "retired", "binding": {"profile": "desktop"}})
    assert unbound["profile"] == "base" and unbound["next_profile"] == "base"
    unbound_personal = public_sandbox(
        {"workbench_kind": "personal_agent", "state": "retired", "binding": None}
    )
    assert (
        unbound_personal["profile"] == "personal_agent"
        and unbound_personal["next_profile"] == "personal_agent"
    )
    assert reasons(unbound_personal["features"]) == {
        "desktop": None,
        "screen_stream": None,
        "browser": None,
        "puppyone_host": None,
    }
    bound = public_sandbox(
        {
            "state": "paused",
            "binding": {"provider": "sprites_v2", "profile": "desktop", "artifact": "x"},
            "sandbox_settings": {"desktop": False},
        }
    )
    assert bound["profile"] == "desktop" and bound["next_profile"] == "base"
    assert reasons(bound["features"])["screen_stream"] is None
    unpaid = public_sandbox(
        {
            "workbench_kind": "personal_agent",
            "state": "running",
            "binding": {"provider": "sprites_v2", "profile": "personal_agent", "artifact": "x"},
            "sandbox_settings": {},
        },
        desktop_entitled=False,
    )
    assert unpaid["desktop_entitled"] is False
    assert reasons(unpaid["features"]) == {
        "desktop": "not_entitled",
        "screen_stream": "requires",
        "browser": "requires",
        "puppyone_host": None,
    }
    unknown = public_sandbox({"state": "running", "binding": {"profile": "from-newer-release"}})
    assert unknown["profile"] == "from-newer-release" and unknown["features"] == []


def test_preview_features_reach_the_client_but_never_the_machine(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES", "screen_stream")
    minimal = PROFILES["base"].__class__("minimal", (), PROFILES["base"].guest)
    stream = next(item for item in resolve_features(minimal) if item["id"] == "screen_stream")
    # A preview stands in for its dependencies too: layout only, nothing behind it.
    assert stream["preview"] and stream["enabled"] and not stream["installed"]
    assert enabled_features(minimal) == ()
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES", "unknown")
    with pytest.raises(ValueError):
        resolve_features(minimal)


def test_a_profile_goes_to_a_configured_provider_that_ships_it(monkeypatch):
    sprites_digest = "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "b" * 64
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", sprites_digest)
    sprites = provider("sprites")
    assert new_binding(sprites)["provider"] == "sprites_v2"
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "desktop")
    # Sprites 2 ships the unified desktop-capable image natively.
    cat_ver = get_catalog().catalog_version
    desktop = new_binding(sprites, {"sandbox_settings": {"desktop": True}})
    assert desktop == {
        "provider": "sprites_v2",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "profile": "desktop",
        "artifact": sprites_digest,
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": cat_ver,
    }
    # No fallback to an unrelated provider when the image is missing.
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "")
    with pytest.raises(ValueError, match="No artifact configured"):
        new_binding(sprites, {"sandbox_settings": {"desktop": True}})
