"""Unit tests for RuntimeCapabilities declarations, provider capability hooks, and dispatch helpers."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.config import settings
from src.platform.sandbox import (
    HOST_EXPORT_COLLABORATION_MODE,
    HOST_EXPORT_TRANSPORT_NONE,
    HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
    HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
    PROVIDERS,
    HostExportHooks,
    InPlaceUpgradeHooks,
    ProvisioningHooks,
    RuntimeCapabilities,
    binding_capabilities,
    default_capabilities,
    ensure_desktop_installed_for,
    ensure_npm_installed_for,
    host_export_transport_kind,
    host_export_transport_wire,
    is_desktop_installed_for,
    is_host_export_mode,
    is_host_export_row,
    provider_binding_extras,
    provider_capabilities,
    provider_capabilities_for_name,
    provider_class,
    resolve_host_export_endpoint,
    row_capabilities,
    supports_in_place_upgrade,
    supports_npm_bootstrap,
    supports_on_demand_desktop,
    supports_provisioning_layers,
    workbench_mount_env,
)


def test_every_registered_provider_declares_complete_capabilities():
    for name in PROVIDERS:
        cls = provider_class(name)
        caps = cls.capabilities
        assert isinstance(caps, RuntimeCapabilities)
        assert isinstance(cls().capabilities, RuntimeCapabilities)
        assert callable(getattr(cls, "capabilities_for", None))
        assert isinstance(cls.capabilities_for(), RuntimeCapabilities)
        assert caps.platforms == frozenset({"linux"})
        assert caps.topology in {"single_host", "host_and_agents"}
        assert caps.host_export_transport in {
            HOST_EXPORT_TRANSPORT_NONE,
            HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
            HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
        }
        assert caps.billing_unit in {"second", "day"}
        assert isinstance(caps.pause_keeps_memory, bool)
        assert isinstance(caps.auto_sleep, bool)
        assert caps.keep_awake in {"none", "api", "in_machine"}
        assert isinstance(caps.custom_images, bool)
        assert isinstance(caps.provisioning_hooks, bool)
        assert isinstance(caps.in_place_upgrade, bool)


def test_declared_capabilities_never_fall_back_to_method_inference():
    class DeclaredAdapter:
        capabilities = RuntimeCapabilities(
            recovery_backend=None,
            custom_images=True,
            provisioning_hooks=False,
            in_place_upgrade=False,
        )

        async def run_layers(self, *_args, **_kwargs):
            return "{}"

        async def replace_compute(self, *_args, **_kwargs):
            return None

    adapter = DeclaredAdapter()
    resolved = provider_capabilities(adapter)
    assert resolved is DeclaredAdapter.capabilities
    assert resolved.provisioning_hooks is False
    assert resolved.custom_images is True
    assert resolved.in_place_upgrade is False
    assert supports_provisioning_layers(adapter) is False
    assert supports_in_place_upgrade(adapter) is False

    # Method inference applies only to undeclared lightweight test fakes.
    undeclared_fake = SimpleNamespace(
        run_layers=AsyncMock(return_value="{}"),
        replace_compute=AsyncMock(),
    )
    inferred = provider_capabilities(undeclared_fake)
    assert inferred.provisioning_hooks is True
    assert inferred.in_place_upgrade is True


def test_sprites_v1_and_v2_capabilities_follow_binding_not_deployment_default(monkeypatch):
    v1_binding = {"provider": "sprites", "api_version": "v1", "artifact": "sha256:abc"}
    v2_binding = {"provider": "sprites", "api_version": "v2", "artifact": "registry/img:v2"}

    # Even when deployment default switches to v2, v1 binding keeps v1 capabilities.
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")

    v1_caps = binding_capabilities(v1_binding)
    assert v1_caps.topology == "single_host"
    assert v1_caps.host_export_transport == HOST_EXPORT_TRANSPORT_NONE
    assert v1_caps.custom_images is False
    assert v1_caps.provisioning_hooks is True
    assert v1_caps.auto_sleep is True
    assert v1_caps.keep_awake == "in_machine"
    assert v1_caps.in_place_upgrade is False
    assert {"screen", "screen_signal"} <= v1_caps.streams
    assert "agent_exec" not in v1_caps.streams

    v2_caps = binding_capabilities(v2_binding)
    assert v2_caps.topology == "host_and_agents"
    assert v2_caps.host_export_transport == HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE
    assert v2_caps.custom_images is True
    assert v2_caps.provisioning_hooks is False
    assert v2_caps.auto_sleep is True
    assert v2_caps.keep_awake == "api"
    assert v2_caps.in_place_upgrade is False

    # And when deployment default switches to v1, v2 binding keeps v2 capabilities.
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    assert default_capabilities().topology == "single_host"
    assert binding_capabilities(v2_binding).topology == "host_and_agents"
    assert row_capabilities({"state": "running", "binding": v1_binding}).topology == "single_host"
    assert (
        row_capabilities({"state": "retired", "binding": v2_binding}).topology == "single_host"
    )  # retired falls back to deployment default


def test_fly_docker_e2b_capability_declarations():
    fly = binding_capabilities({"provider": "fly"})
    assert fly.topology == "host_and_agents"
    assert fly.host_export_transport == HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK
    assert fly.custom_images is True
    assert fly.provisioning_hooks is False
    assert fly.in_place_upgrade is True
    assert fly.auto_sleep is False
    assert fly.keep_awake == "none"

    docker = binding_capabilities({"provider": "docker"})
    assert docker.topology == "host_and_agents"
    assert docker.host_export_transport == HOST_EXPORT_TRANSPORT_NONE
    assert docker.custom_images is True
    assert docker.provisioning_hooks is False
    assert docker.in_place_upgrade is True

    e2b = binding_capabilities({"provider": "e2b"})
    assert e2b.topology == "host_and_agents"
    assert e2b.host_export_transport == HOST_EXPORT_TRANSPORT_NONE
    assert e2b.custom_images is True
    assert e2b.provisioning_hooks is False
    assert e2b.pause_keeps_memory is True
    assert e2b.in_place_upgrade is False


def test_provider_hook_protocols():
    sprites_cls = provider_class("sprites_v1")
    modern = provider_class("sprites_v2")
    fly_cls = provider_class("fly")
    docker_cls = provider_class("docker")
    e2b_cls = provider_class("e2b")

    assert isinstance(sprites_cls(), ProvisioningHooks)
    assert not isinstance(sprites_cls(), HostExportHooks)
    assert isinstance(modern(), HostExportHooks)
    assert not isinstance(modern(), ProvisioningHooks)
    assert not isinstance(sprites_cls(), InPlaceUpgradeHooks)

    assert not isinstance(fly_cls(), ProvisioningHooks)
    assert isinstance(fly_cls(), InPlaceUpgradeHooks)

    assert not isinstance(docker_cls(), ProvisioningHooks)
    assert isinstance(docker_cls(), InPlaceUpgradeHooks)

    assert not isinstance(e2b_cls(), ProvisioningHooks)
    assert not isinstance(e2b_cls(), InPlaceUpgradeHooks)


def test_wire_translation_and_host_export_helpers():
    assert host_export_transport_wire(HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK) == "fly_6pn"
    assert host_export_transport_wire(HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE) == "sprites_internal"
    assert host_export_transport_wire(HOST_EXPORT_TRANSPORT_NONE) is None

    assert host_export_transport_kind("fly_6pn") == HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK
    assert host_export_transport_kind("sprites_internal") == HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE
    assert host_export_transport_kind(None) == HOST_EXPORT_TRANSPORT_NONE

    assert is_host_export_mode(HOST_EXPORT_COLLABORATION_MODE) is True
    assert is_host_export_mode("shared_machine") is False
    assert is_host_export_row(
        {"collaboration_mode": HOST_EXPORT_COLLABORATION_MODE, "host_workbench_id": "wb-1"}
    )
    assert not is_host_export_row({"collaboration_mode": HOST_EXPORT_COLLABORATION_MODE})


def test_provider_binding_extras_and_mount_env(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    assert provider_binding_extras("sprites") == {"api_version": "v1"}
    assert provider_binding_extras("fly") == {}
    assert (
        provider_binding_extras(
            "sprites", host_row={"binding": {"provider": "sprites", "api_version": "v2"}}
        )
        == {"api_version": "v2"}
    )

    assert (
        provider_capabilities_for_name(
            "sprites", host_row={"binding": {"provider": "sprites", "api_version": "v2"}}
        ).topology
        == "host_and_agents"
    )

    v1_env = workbench_mount_env(
        {"provider": "sprites", "api_version": "v1"},
        host_workbench_id=None,
    )
    assert v1_env == {"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"}

    v2_env = workbench_mount_env(
        {"provider": "sprites", "api_version": "v2"},
        host_workbench_id="host-1",
        protocol="nfs",
    )
    assert v2_env == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
        "PUPPYONE_HOST_EXPORT_PROTOCOL": "nfs",
        "PUPPYONE_HOST_EXPORT_TRANSPORT": "sprites_internal",
    }

    fly_env = workbench_mount_env(
        {"provider": "fly"},
        host_workbench_id="host-1",
        protocol="nfs",
    )
    assert fly_env == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
        "PUPPYONE_HOST_EXPORT_PROTOCOL": "nfs",
    }


def test_resolve_host_export_endpoint_for_fly_and_sprites(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", "puppyone-fly-app")
    fly_ep = resolve_host_export_endpoint(
        {"binding": {"provider": "fly"}, "resource": {"resource_id": "m-123"}}
    )
    assert fly_ep["transport"] == "fly_6pn"
    assert fly_ep["transport_kind"] == HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK
    assert fly_ep["host_target"] == "m-123.vm.puppyone-fly-app.internal"

    sprite_id = "pw-" + "0" * 32
    sprites_ep = resolve_host_export_endpoint(
        {
            "binding": {"provider": "sprites", "api_version": "v2"},
            "resource": {"resource_id": sprite_id, "cluster": "ord"},
        }
    )
    assert sprites_ep["transport"] == "sprites_internal"
    assert sprites_ep["transport_kind"] == HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE
    assert sprites_ep["host_target"] == f"workspace--{sprite_id}.sprite.internal"


@pytest.mark.asyncio
async def test_capability_dispatch_helpers_support_providers_and_lightweight_fakes():
    fake_v1 = SimpleNamespace(
        run_layers=AsyncMock(return_value="{}"),
        is_desktop_installed=AsyncMock(return_value=True),
        ensure_desktop_installed=AsyncMock(return_value=True),
        ensure_npm_installed=AsyncMock(return_value=True),
    )
    assert provider_capabilities(fake_v1).provisioning_hooks is True
    assert supports_provisioning_layers(fake_v1) is True
    assert supports_on_demand_desktop(fake_v1) is True
    assert supports_npm_bootstrap(fake_v1) is True
    assert supports_in_place_upgrade(fake_v1) is False
    assert await is_desktop_installed_for(fake_v1, object()) is True
    assert await ensure_desktop_installed_for(fake_v1, object()) is True
    assert await ensure_npm_installed_for(fake_v1, object()) is True

    # Sprites v2 binding on a real SpritesRuntimeProvider disables v1 on-demand hooks.
    sprites = provider_class("sprites_v2")()
    legacy = provider_class("sprites_v1")()
    v2_binding = {"provider": "sprites", "api_version": "v2"}
    v1_binding = {"provider": "sprites", "api_version": "v1"}
    assert supports_provisioning_layers(legacy, binding=v1_binding) is True
    assert supports_provisioning_layers(sprites, binding=v2_binding) is False
    assert supports_on_demand_desktop(legacy, binding=v1_binding) is True
    assert supports_on_demand_desktop(sprites, binding=v2_binding) is False
    assert await is_desktop_installed_for(sprites, object(), binding=v2_binding) is None
    assert await ensure_desktop_installed_for(sprites, object(), binding=v2_binding) is False
