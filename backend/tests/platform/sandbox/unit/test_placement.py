"""Tests for the placement layer, selection parity, additive binding fields, and legacy reads."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox import (
    PROFILES,
    ComputerCatalog,
    ComputerRequest,
    Offering,
    OfferingBilling,
    OfferingImage,
    OSVersion,
    PlacementRule,
    default_provider,
    get_catalog,
    project_provider,
    read_binding_metadata,
    select_computer,
    sort_offerings,
    workspace_providers,
)
from src.platform.workspace.lifecycle import WorkbenchLifecycle, new_binding


@pytest.mark.parametrize(
    ("sandbox_provider", "sandbox_type", "e2b_key", "expected"),
    [
        ("sprites", "docker", "", "sprites_v2"),
        ("sprites_v2", "docker", "", "sprites_v2"),
        ("docker", "sprites_v2", "", "docker"),
        ("e2b", "docker", "", "e2b"),
        ("auto", "sprites_v2", "", "sprites_v2"),
        ("auto", "sprites", "", "sprites_v2"),
        ("auto", "auto", "key-123", "e2b"),
        ("auto", "auto", "", "docker"),
    ],
)
def test_default_provider_selection_parity(
    monkeypatch, sandbox_provider, sandbox_type, e2b_key, expected
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", sandbox_provider)
    monkeypatch.setattr(settings, "SANDBOX_TYPE", sandbox_type)
    monkeypatch.setattr(settings, "E2B_API_KEY", e2b_key)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "base")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "")

    assert default_provider() == expected
    decision = select_computer(ComputerRequest())
    assert decision.provider == expected
    assert decision.platform == "linux"
    assert decision.arch == "x86_64"
    assert decision.catalog_version == get_catalog().catalog_version


def test_workspace_providers_and_project_host_affinity_parity(monkeypatch):
    monkeypatch.setattr(settings, "APP_ENV", "staging")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "sprites_v1,sprites")
    assert workspace_providers() == ("sprites_v2", "sprites_v1")

    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "docker")
    with pytest.raises(ValueError, match="cannot use Docker"):
        workspace_providers()

    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "sprites_v2")
    assert project_provider(None) == "sprites_v2"
    assert project_provider({"binding": {"provider": "sprites_v2"}}) == "sprites_v2"

    # Placement follows project host affinity onto Sprites 2 even when default is Sprites v1.
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    decision = select_computer(
        ComputerRequest(
            host_row={"binding": {"provider": "sprites_v2", "profile": "base", "artifact": "img"}},
            row={"workbench_kind": "personal_agent"},
        )
    )
    assert decision.provider == "sprites_v2"
    assert decision.os_version == "debian-12"
    assert decision.offering.id == "sprites_v2/debian-12/x86_64"
    assert decision.binding_extras["api_version"] == "v2"
    assert decision.binding_extras["target_id"] == "sprites-v2"


def test_sprites_v1_vs_v2_new_binding_metadata(monkeypatch):
    cat = get_catalog()

    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", "a" * 64)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_BUNDLE", "fixture")
    sprites_v1_prov = SimpleNamespace(
        name="sprites", artifact=Mock(return_value="sha256:" + "a" * 64)
    )
    b_v1 = new_binding(sprites_v1_prov, {"is_default": True, "workbench_kind": "project_host"})
    assert b_v1 == {
        "provider": "sprites_v1",
        "binding_version": 2,
        "target_id": "sprites-v1",
        "topology": "single_host",
        "workspace_link": "none",
        "transport": "provider_exec",
        "artifact_kind": "bundle",
        "profile": "desktop",
        "artifact": "sha256:" + "a" * 64,
        "platform": "linux",
        "os_version": "ubuntu-26.04",
        "arch": "x86_64",
        "offering": "sprites_v1/ubuntu-26.04/x86_64",
        "catalog_version": cat.catalog_version,
        "api_version": "v1",
    }

    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    v2_img = "ghcr.io/puppyone/sandbox@sha256:" + "b" * 64
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", v2_img)
    sprites_v2_prov = SimpleNamespace(name="sprites", artifact=Mock(return_value=v2_img))
    b_v2 = new_binding(sprites_v2_prov, {"is_default": True, "workbench_kind": "project_host"})
    assert b_v2 == {
        "provider": "sprites_v2",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "profile": "base",
        "artifact": v2_img,
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": cat.catalog_version,
    }


def test_legacy_binding_reads_as_linux_legacy_without_mutating():
    legacy = {"provider": "sprites_v2", "profile": "base", "artifact": "registry.fly.io/app@sha256:abc"}
    snapshot = dict(legacy)

    meta = read_binding_metadata(legacy)
    assert meta.provider == "sprites_v2"
    assert meta.profile == "base"
    assert meta.artifact == "registry.fly.io/app@sha256:abc"
    assert meta.platform == "linux"
    assert meta.os_version == "legacy"
    assert meta.arch is None
    assert meta.offering is None
    assert meta.catalog_version is None
    assert meta.is_legacy is True
    assert legacy == snapshot  # Never mutated in place.

    # Empty / None binding also reads safely as linux/legacy/base.
    empty_meta = read_binding_metadata(None)
    assert empty_meta.platform == "linux"
    assert empty_meta.os_version == "legacy"
    assert empty_meta.profile == "base"
    assert empty_meta.is_legacy is True

    # New binding with platform + os_version is not legacy.
    modern = {
        **legacy,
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
        "catalog_version": "sha256:" + "0" * 64,
    }
    modern_meta = read_binding_metadata(modern)
    assert modern_meta.is_legacy is False
    assert modern_meta.platform == "linux"
    assert modern_meta.os_version == "debian-12"
    assert modern_meta.offering == "sprites_v2/debian-12/x86_64"


def _multi_os_catalog() -> ComputerCatalog:
    os_versions = {
        "windows-11-24h2": OSVersion(
            id="windows-11-24h2",
            family="windows",
            display_name="Windows 11 24H2",
            arch=("x86_64",),
            status="available",
            agent_runtime=True,
            computer_use=True,
        ),
        "windows-7-sp1": OSVersion(
            id="windows-7-sp1",
            family="windows",
            display_name="Windows 7",
            arch=("x86_64",),
            status="retired",
            agent_runtime=False,
            computer_use=False,
        ),
        "windows-headless": OSVersion(
            id="windows-headless",
            family="windows",
            display_name="Windows Server Core",
            arch=("x86_64",),
            status="available",
            agent_runtime=True,
            computer_use=False,
        ),
    }
    orgo = Offering(
        id="orgo/windows-11-24h2/x86_64",
        provider="orgo",
        os_version="windows-11-24h2",
        arch="x86_64",
        image=OfferingImage(kind="template", ref="orgo-template://win11"),
        regions=("apac", "us", "eu"),
        billing=OfferingBilling(unit="second", price={"usd_per_hour": 0.10}),
        status="enabled",
    )
    daytona = Offering(
        id="daytona/windows-11-24h2/x86_64",
        provider="daytona",
        os_version="windows-11-24h2",
        arch="x86_64",
        image=OfferingImage(kind="template", ref="daytona://win11"),
        regions=("us", "eu"),
        billing=OfferingBilling(unit="second", price={"usd_per_hour": 0.08}),
        status="enabled",
    )
    daytona_core = Offering(
        id="daytona/windows-headless/x86_64",
        provider="daytona",
        os_version="windows-headless",
        arch="x86_64",
        image=OfferingImage(kind="template", ref="daytona://win-core"),
        regions=("us",),
        billing=OfferingBilling(unit="second", price={"usd_per_hour": 0.05}),
        status="enabled",
    )
    offerings = {item.id: item for item in (orgo, daytona, daytona_core)}
    return ComputerCatalog(
        profiles=PROFILES,
        os_versions=os_versions,
        offerings=offerings,
        offerings_by_provider={"orgo": (orgo,), "daytona": (daytona, daytona_core)},
        placement={
            "windows": PlacementRule(
                family="windows",
                providers=("orgo", "daytona"),
                prefer="nearest_region_then_cheapest",
            )
        },
        catalog_version="sha256:" + "9" * 64,
    )


def test_fixed_prefer_rules_and_version_guardrails():
    cat = _multi_os_catalog()
    orgo = cat.offerings["orgo/windows-11-24h2/x86_64"]
    daytona = cat.offerings["daytona/windows-11-24h2/x86_64"]

    # nearest_region_then_cheapest: APAC picks Orgo (only APAC offering); US picks cheaper Daytona.
    d_apac = select_computer(
        ComputerRequest(profile="personal_agent", os_version="windows-11-24h2", region="apac"),
        catalog=cat,
    )
    assert d_apac.offering.id == orgo.id

    d_us = select_computer(
        ComputerRequest(profile="personal_agent", os_version="windows-11-24h2", region="us"),
        catalog=cat,
    )
    assert d_us.offering.id == daytona.id

    # cheapest sorts by price regardless of provider order.
    cheapest_ranked = sort_offerings(
        [orgo, daytona],
        rule=PlacementRule(family="windows", providers=("orgo", "daytona"), prefer="cheapest"),
    )
    assert [o.id for o in cheapest_ranked] == [daytona.id, orgo.id]

    # listed_order preserves provider order.
    listed_ranked = sort_offerings(
        [daytona, orgo],
        rule=PlacementRule(family="windows", providers=("orgo", "daytona"), prefer="listed_order"),
    )
    assert [o.id for o in listed_ranked] == [orgo.id, daytona.id]

    # Retired OS version is refused.
    with pytest.raises(ValueError, match="retired"):
        select_computer(ComputerRequest(os_version="windows-7-sp1"), catalog=cat)

    # Desktop profile on OS version with computer_use=False is refused.
    with pytest.raises(ValueError, match="No enabled offering"):
        select_computer(
            ComputerRequest(profile="personal_agent", os_version="windows-headless"),
            catalog=cat,
        )


@pytest.mark.asyncio
async def test_apply_profile_writes_new_catalog_fields_via_update_binding_and_resource(monkeypatch):
    new_digest = "registry.fly.io/desktop@sha256:" + "f" * 64
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROFILE", "desktop")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", new_digest)

    sprite_provider = SimpleNamespace(
        name="sprites_v2",
        artifact=Mock(return_value="registry.fly.io/base@sha256:" + "0" * 64),
        preflight=AsyncMock(),
        replace_compute=AsyncMock(),
        aclose=AsyncMock(),
    )
    updated_calls = []

    def update_binding_and_resource(row, binding, resource):
        updated_calls.append((binding, resource))
        return {**row, "binding": binding, "resource": resource}

    repo = SimpleNamespace(
        has_active_occupants=Mock(return_value=False),
        update_binding_and_resource=update_binding_and_resource,
        get=Mock(return_value=None),
    )

    class FakeChannel:
        def __init__(self, row, **_kw):
            self.row = row
            self.resource = dict(row["resource"])
            self.runtime = sprite_provider
            self.artifact = row["binding"]["artifact"]

        async def close(self):
            return None

    service = SimpleNamespace(
        repository=repo,
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        channel_factory=FakeChannel,
        providers=lambda _name=None: sprite_provider,
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
        context=Mock(),
        request_open=AsyncMock(side_effect=lambda _u, _p, r: r),
    )
    lifecycle = WorkbenchLifecycle(service)

    legacy_row = {
        "id": str(uuid4()),
        "generation": str(uuid4()),
        "project_id": str(uuid4()),
        "user_id": str(uuid4()),
        "state": "paused",
        "binding": {"provider": "sprites_v2", "profile": "base", "artifact": "old-img"},
        "resource": {"provider": "sprites_v2", "resource_id": "m-1", "image_id": "old-img"},
        "sandbox_settings": {"desktop": True},
    }

    result = await lifecycle.apply_profile(legacy_row)
    assert len(updated_calls) == 1
    written_binding, _ = updated_calls[0]
    assert written_binding == {
        "provider": "sprites_v2",
        "profile": "desktop",
        "artifact": new_digest,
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
    assert result["binding"] == written_binding


@pytest.mark.parametrize("region", ["cn-mainland", "auto", "  "])
def test_explicit_windows_region_never_falls_back_to_another_market(region):
    with pytest.raises(ValueError, match=r"region|No enabled offering"):
        select_computer(
            ComputerRequest(profile="desktop", os_version="windows-11-24h2", region=region),
            catalog=_multi_os_catalog(),
        )


def test_windows_region_is_preserved_in_the_binding():
    result = select_computer(
        ComputerRequest(profile="desktop", os_version="windows-11-24h2", region=" EU "),
        catalog=_multi_os_catalog(),
    )
    assert result.binding("pinned")["region"] == "eu"
