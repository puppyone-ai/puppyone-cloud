"""A new default must not strand old workspace intents, tasks or maintenance."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import Settings, settings
from src.platform.sandbox import (
    WorkspaceUnavailable,
    bindings,
    require_binding,
    workspace_providers,
)
from tests.agent.runtime.test_workspace_readiness import lifecycle


@pytest.fixture
def cutover(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "sprites_v1")
    owner, row, sprite = lifecycle()
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "new-worker")
    sprite.name = "sprites_v2"
    sprite.artifact = Mock(return_value="new-worker")
    sprites_v1 = SimpleNamespace(
        name="sprites_v1",
        capabilities=sprite.capabilities,
        validate=Mock(),
        preflight=AsyncMock(),
        aclose=AsyncMock(),
    )
    owner.providers = Mock(
        side_effect=lambda name: {None: sprite, "sprites_v2": sprite, "sprites_v1": sprites_v1}[name]
    )
    row.update(
        binding={"provider": "sprites_v1", "artifact": "old-worker"},
        resource={"provider": "sprites_v1", "resource_id": "old-machine"},
    )
    owner.repository.request_open.side_effect = lambda row, *_: row
    return owner, row, sprite, sprites_v1


def test_sprites_is_the_source_default_and_retention_is_explicit_for_existing_bindings():
    assert Settings.model_fields["CLOUD_AGENT_SANDBOX_PROVIDER"].default == "sprites_v2"
    assert Settings.model_fields["CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS"].default == ""


@pytest.mark.asyncio
async def test_existing_sprites_v1_reopen_does_not_use_new_default_credentials(cutover):
    owner, row, sprite, sprites_v1 = cutover
    sprite.validate.side_effect = ValueError("new provider not configured yet")
    await owner.request("user", "project", row)
    assert owner.repository.request_open.call_args.args[1] == row["binding"]
    sprites_v1.validate.assert_called_once_with("old-worker", row["resource"])
    sprite.validate.assert_not_called()
    owner.channel_factory.assert_not_called()


@pytest.mark.asyncio
async def test_retired_workspace_selects_sprites_for_the_next_generation(cutover):
    owner, row, sprite, sprites_v1 = cutover
    row.update(state="retired", resource=None)
    await owner.request("user", "project", row)
    from src.platform.sandbox import get_catalog

    assert owner.repository.request_open.call_args.args[1] == {
        "provider": "sprites_v2",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "profile": "base",
        "artifact": "new-worker",
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": get_catalog().catalog_version,
    }
    sprite.validate.assert_called_once()
    sprites_v1.validate.assert_not_called()


@pytest.mark.asyncio
async def test_removing_retained_provider_fails_closed_without_rebinding(cutover, monkeypatch):
    owner, row, _, sprites_v1 = cutover
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "")
    with pytest.raises(WorkspaceUnavailable, match="not_configured"):
        await owner.request("user", "project", row)
    assert row["binding"]["provider"] == "sprites_v1"
    owner.repository.request_open.assert_not_called()
    sprites_v1.validate.assert_not_called()


@pytest.mark.asyncio
async def test_preflight_cache_is_separate_for_each_provider_and_artifact(cutover):
    owner, row, sprite, sprites_v1 = cutover
    row["resource"] = None
    await owner.preflight(row)
    await owner.preflight(row)
    await owner.preflight({**row, "binding": {"provider": "sprites_v2", "artifact": "new-worker"}})
    await owner.preflight({**row, "binding": {"provider": "sprites_v2", "artifact": "next-worker"}})
    sprites_v1.preflight.assert_awaited_once_with("old-worker")
    assert sprite.preflight.await_count == 2


@pytest.mark.asyncio
async def test_worker_drains_old_and_new_pending_queues(cutover):
    owner, old, *_ = cutover
    new = {**old, "id": "new", "resource": None, "binding": {"provider": "sprites_v2", "artifact": "new-worker"}}
    stop, executed = asyncio.Event(), []
    owner.repository.pending.side_effect = lambda name, pool: [old] if name == "sprites_v1" else [new] if name == "sprites_v2" else []

    async def execute(row):
        executed.append(row["binding"]["provider"])
        if len(executed) == 2:
            stop.set()

    owner.execute = execute
    async with asyncio.timeout(3):
        await owner.serve(stop=stop, grace=1)
    assert sorted(executed) == ["sprites_v1", "sprites_v2"]
    assert {call.args[0] for call in owner.repository.pending.call_args_list} == {"sprites_v1", "sprites_v2", "sprites"}


@pytest.mark.asyncio
async def test_one_provider_failure_does_not_skip_other_provider_maintenance(cutover):
    owner, old, _, sprites_v1 = cutover
    old["state"] = "pausing"
    new = {**old, "id": "new", "resource": None, "binding": {"provider": "sprites_v2", "artifact": "new-worker"}}
    owner.repository.due.side_effect = lambda name, pool: [old] if name == "sprites_v1" else [new] if name == "sprites_v2" else []
    owner.repository.lifecycle_claim.side_effect = lambda row: {"acquired": True, "workbench": row}
    owner.repository.get.return_value = new

    async def pause(row):
        if row["binding"]["provider"] == "sprites_v2":
            raise RuntimeError("provider unavailable")

    owner.pause = AsyncMock(side_effect=pause)
    await owner.reap()
    assert [call.args[0]["binding"]["provider"] for call in owner.pause.call_args_list] == [
        "sprites_v2",
        "sprites_v1",
    ]
    sprites_v1.validate.assert_called_once()


@pytest.mark.asyncio
async def test_agent_capability_accepts_a_retained_workspace_provider(cutover, monkeypatch):
    _, row, _, sprites_v1 = cutover
    monkeypatch.setattr(bindings, "runtime_provider", lambda name: sprites_v1)
    await require_binding(row["binding"], row["resource"], workspace_only=True)
    sprites_v1.validate.assert_called_once_with("old-worker", row["resource"])


def test_hosted_cutover_cannot_enable_local_docker(cutover, monkeypatch):
    monkeypatch.setattr(settings, "APP_ENV", "production")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "docker")
    with pytest.raises(ValueError, match="Docker"):
        workspace_providers()
