"""New projects follow admission policy. Children and existing machines follow their owner."""

from hashlib import sha256

import pytest

from src.config import settings
from src.platform import sandbox
from src.platform.workspace.lifecycle import new_binding

IMAGE = "example.invalid/runtime@sha256:" + "b" * 64


@pytest.fixture
def mixed(monkeypatch, tmp_path):
    bundle = tmp_path / "worker.tar.gz"
    bundle.write_bytes(b"fixture")
    for key, value in {
        "SANDBOX_PROVIDER": "sprites",
        "EXISTING_SANDBOX_PROVIDERS": "sprites_v2",
        "SPRITES_API_MODE": "v1",
        "SPRITES_BUNDLE": str(bundle),
        "SPRITES_SHA256": sha256(bundle.read_bytes()).hexdigest(),
        "SPRITES_IMAGE": IMAGE,
        "SPRITES_IMAGE_AUTH": "",
        "SPRITES_TOKEN": "historical",
    }.items():
        monkeypatch.setattr(settings, "CLOUD_AGENT_" + key, value)
    return {
        "binding": {"provider": "sprites", "artifact": IMAGE, "profile": "base"},
        "resource": {"provider": "sprites", "api_version": "v2", "image_id": IMAGE},
    }


def test_rollback_does_not_install_v1_bundle_on_existing_v2_project(mixed):
    result = new_binding(
        sandbox.runtime_provider(), {"workbench_kind": "personal_agent"}, host_row=mixed
    )
    assert result["os_version"] == "debian-12"
    assert result["artifact"] == IMAGE
    assert result["api_version"] == "v2"
    assert sandbox.binding_for_write(result)["provider"] == "sprites_v2"


def test_legacy_write_gate_and_explicit_mode_do_not_change_existing_owners(mixed, monkeypatch):
    legacy = sandbox.binding_for_write(
        new_binding(sandbox.runtime_provider(), {"is_default": True})
    )
    assert legacy["provider"] == "sprites"
    assert legacy["api_version"] == "v1"
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    modern = sandbox.binding_for_write(
        new_binding(sandbox.runtime_provider(), {"is_default": True})
    )
    assert modern["provider"] == "sprites_v2"
    assert modern["artifact"] == IMAGE
    assert sandbox.bound_provider(legacy) == "sprites_v1"
    assert sandbox.binding_capabilities(legacy).topology == "single_host"


@pytest.mark.parametrize(
    "binding,resource",
    [
        ({"provider": "sprites"}, {}),
        ({"provider": "sprites", "artifact": "sha256:abc"}, {}),
        ({"provider": "sprites", "api_version": "v1"}, {"api_version": "v2"}),
        ({"provider": "sprites_v1"}, {"image_id": IMAGE}),
        ({"provider": "sprites", "artifact": IMAGE}, {"provider": "sprites_v1"}),
        ({"provider": "sprites_v2", "target_id": "unknown"}, {}),
        ({"provider": "sprites_v2", "binding_version": 2}, {}),
        ({"provider": "sprites", "artifact": IMAGE}, {"image_id": IMAGE.replace("b", "c")}),
    ],
)
def test_unknown_and_conflicting_identity_is_rejected(mixed, binding, resource):
    with pytest.raises(ValueError):
        sandbox.bound_provider(binding, resource)


def test_host_affinity_applies_to_region_and_os_requests(mixed, monkeypatch):
    decision = sandbox.select_computer(sandbox.ComputerRequest(region="us", host_row=mixed))
    assert decision.provider == "sprites_v2"
    assert decision.binding()["artifact"] == IMAGE
    with pytest.raises(ValueError):
        decision.binding("sha256:" + "a" * 64)
    with pytest.raises(ValueError, match="No enabled offering"):
        sandbox.select_computer(sandbox.ComputerRequest(os_version="ubuntu-26.04", host_row=mixed))
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V2_NEW_MEMBERS", False)
    with pytest.raises(ValueError, match="members disabled"):
        sandbox.select_computer(sandbox.ComputerRequest(host_row=mixed))
    assert sandbox.bound_provider(mixed["binding"], mixed["resource"]) == "sprites_v2"


@pytest.mark.asyncio
async def test_targets_isolate_credentials_capacity_and_connections(mixed, monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_LEGACY_API_MODE", "v1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V2_TOKEN", "")
    with pytest.raises(sandbox.WorkspaceUnavailable):
        await sandbox.require_binding(mixed["binding"], mixed["resource"], workspace_only=True)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V2_TOKEN", "second")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V1_TOKEN", "")
    await sandbox.require_binding(mixed["binding"], mixed["resource"], workspace_only=True)
    first = sandbox.runtime_provider("sprites_v1")
    second = sandbox.runtime_provider("sprites_v2")
    assert first.api_client.token == first.exec_client.token == "historical"
    assert second.api_client.token == second.exec_client.token == "second"
    assert first.api_client.api_version == first.exec_client.api_version == ""
    assert second.api_client.api_version == second.exec_client.api_version != ""
    assert first.rate_limiter is not second.rate_limiter
    assert first.rate_limiter is sandbox.runtime_provider("sprites_v1").rate_limiter
    resource = {
        "provider": "sprites_v2",
        "target_id": second.target_id,
        "resource_id": "pw-" + "a" * 32,
    }
    conn = sandbox.RuntimeConnection(sandbox.resource_identity(resource))
    with pytest.raises(PermissionError):
        conn.validate({**resource, "target_id": "other"})
    with pytest.raises(ValueError):
        await second.cleanup({**resource, "target_id": "other"})
    with pytest.raises(ValueError):
        await first.cleanup(resource)
    await first.aclose()
    await second.aclose()


@pytest.mark.asyncio
async def test_ambiguous_id_only_cleanup_never_looks_in_default_account(mixed, monkeypatch):
    from unittest.mock import Mock

    from src.platform.sandbox import resources

    factory = Mock()
    monkeypatch.setattr(resources, "runtime_provider", factory)
    for operation in (resources.destroy_resource, resources.resource_absent):
        for name in ("sprites", "sprites_v1", "sprites_v2"):
            with pytest.raises(ValueError):
                await operation(name, "pw-" + "1" * 32, target_id="wrong")
    factory.assert_not_called()


@pytest.mark.asyncio
async def test_request_persists_same_binding_that_passed_preflight(mixed, monkeypatch):
    from tests.agent.runtime.workspace_readiness_support import lifecycle

    owner, row, provider = lifecycle("retired")
    row.update(binding=None, resource=None, is_default=True)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    provider.name = "sprites_v2"
    provider.preflight.side_effect = lambda _: monkeypatch.setattr(
        settings, "CLOUD_AGENT_SPRITES_IMAGE", "changed"
    )
    owner.repository.request_open.side_effect = lambda row, *_: row
    await owner.request("user", "project", row)
    provider.preflight.assert_awaited_once_with(IMAGE)
    binding = owner.repository.request_open.call_args.args[1]
    assert binding["artifact"] == IMAGE and binding["provider"] == provider.name


@pytest.mark.asyncio
async def test_member_does_not_bind_if_parent_replaced_during_preflight(mixed, monkeypatch):
    from tests.agent.runtime.workspace_readiness_support import lifecycle

    owner, row, provider = lifecycle("retired")
    row.update(
        binding=None, resource=None, host_workbench_id="host", workbench_kind="personal_agent"
    )
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    provider.name = "sprites_v2"
    owner.repository.get.side_effect = [{**mixed, "generation": 1}, {**mixed, "generation": 2}]
    with pytest.raises(sandbox.WorkspaceUnavailable, match="host_unavailable"):
        await owner.request("user", "project", row)
    owner.repository.request_open.assert_not_called()


def test_retired_provider_identity_cannot_be_rebound_to_a_sprite(mixed):
    # Unsupported persisted resources require explicit recovery. Never use the default account.
    previous = {"binding": {"provider": "retired_provider"}, "state": "paused"}
    with pytest.raises(ValueError, match="Unsupported"):
        sandbox.project_provider(previous)
    assert previous["binding"]["provider"] == "retired_provider"
    assert sandbox.project_provider({"state": "retired"}) == sandbox.default_provider()
