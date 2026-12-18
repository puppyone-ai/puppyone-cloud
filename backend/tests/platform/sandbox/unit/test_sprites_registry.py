"""Unit tests for Level 2-1 project-host provider affinity and dual-layer host-export."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox import project_provider
from src.platform.workspace.lifecycle import WorkbenchLifecycle, new_binding


def test_project_provider_follows_project_host_and_defaults_for_new_projects(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    assert project_provider(None) == "sprites_v2"
    assert project_provider({"binding": {"provider": "fly"}}) == "fly"
    assert project_provider({"resource": {"provider": "fly"}}) == "fly"
    with pytest.raises(ValueError, match="identity"):
        project_provider({"binding": {"provider": "sprites"}})


def test_new_binding_keeps_legacy_fly_project_members_on_fly_while_new_projects_use_sprites(
    monkeypatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "fly")

    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "fixture@sha256:" + "a" * 64)
    sprites_prov = SimpleNamespace(
        name="sprites",
        artifact=Mock(return_value="ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "a" * 64),
    )
    fly_prov = SimpleNamespace(
        name="fly",
        artifact=Mock(return_value="registry.fly.io/app@sha256:" + "b" * 64),
    )

    def providers(name):
        return {"sprites": sprites_prov, "fly": fly_prov}[name]

    # New Project Host -> sprites.
    host_binding = new_binding(
        sprites_prov,
        {"is_default": True, "workbench_kind": "project_host"},
        providers=providers,
    )
    assert host_binding["provider"] == "sprites_v2"
    assert host_binding["profile"] == "base"

    # New Personal Agent on a Sprites Project -> sprites.
    sprites_host_row = {
        "id": "host-sp",
        "binding": host_binding,
        "resource": {"provider": "sprites"},
    }
    pa_sprites = new_binding(
        sprites_prov,
        {"is_default": False, "workbench_kind": "personal_agent", "host_workbench_id": "host-sp"},
        host_row=sprites_host_row,
        providers=providers,
    )
    assert pa_sprites["provider"] == "sprites_v2"
    assert pa_sprites["profile"] == "personal_agent"

    # New Personal Agent on a legacy Fly Project -> stays on fly (never crosses providers).
    fly_host_row = {
        "id": "host-fly",
        "binding": {
            "provider": "fly",
            "profile": "base",
            "artifact": "registry.fly.io/app@sha256:" + "b" * 64,
        },
        "resource": {"provider": "fly"},
    }
    pa_fly = new_binding(
        sprites_prov,
        {"is_default": False, "workbench_kind": "personal_agent", "host_workbench_id": "host-fly"},
        host_row=fly_host_row,
        providers=providers,
    )
    assert pa_fly["provider"] == "fly"
    assert pa_fly["profile"] == "personal_agent"
    assert pa_fly["artifact"] == "registry.fly.io/app@sha256:" + "b" * 64


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_mount", [False, True])
async def test_workspace_link_revokes_sprites_grant_on_mount_failure_or_host_pause(fail_mount):
    host_id = str(uuid4())
    agent_id = str(uuid4())
    host_sprite = "pw-" + "1" * 32
    agent_sprite = "pw-" + "2" * 32

    host_row = {
        "id": host_id,
        "project_id": "proj-1",
        "generation": str(uuid4()),
        "compute_epoch": 3,
        "state": "running",
        "owner_deleted_at": None,
        "binding": {
            "provider": "sprites",
            "api_version": "v2",
            "profile": "base",
            "artifact": "img",
        },
        "resource": {
            "provider": "sprites",
            "resource_id": host_sprite,
            "cluster": "p-abc",
        },
    }
    agent_row = {
        "id": agent_id,
        "generation": str(uuid4()),
        "user_id": "user-1",
        "project_id": "proj-1",
        "host_workbench_id": host_id,
        "collaboration_mode": "fly_host_export",
        "binding": {
            "provider": "sprites",
            "api_version": "v2",
            "profile": "personal_agent",
            "artifact": "img",
        },
        "resource": {
            "provider": "sprites",
            "resource_id": agent_sprite,
            "cluster": "p-abc",
        },
    }

    sprites_runtime = SimpleNamespace(
        host_export_endpoint=lambda res: {
            "transport": "sprites_internal",
            "host_target": f"workspace--{res['resource_id']}.sprite.internal",
            "port": 2222,
            "cluster": res["cluster"],
        },
        ensure_host_export_grant=AsyncMock(return_value="ws-grant-123"),
        revoke_host_export_grant=AsyncMock(),
        aclose=AsyncMock(),
    )

    host_controls = []
    agent_controls = []

    class FakeChannel:
        def __init__(self, row):
            self.row = row
            self.resource = row["resource"]
            self.runtime = sprites_runtime

        async def connect(self):
            return self

        async def close(self):
            return None

        async def control(self, action, payload=None):
            if self.row["id"] == host_id:
                host_controls.append((action, payload))
                if action == "capabilities":
                    return {"host_export": 1}
                if action == "host-export-start":
                    return {
                        "protocol": "nfs_ganesha",
                        "transport": "sprites_internal",
                        "host_ip": "127.0.0.1",
                        "port": 2222,
                        "host_public_key": "ssh-ed25519 AAAA" + "B" * 40,
                        "export_path": "/repo",
                    }
                return {"granted": True}
            agent_controls.append((action, payload))
            if action == "capabilities":
                return {
                    "host_export": 1,
                    "runtime": {
                        "runtime_protocol": 1,
                        "file_protocol": 1,
                        "build_id": "a" * 64,
                        "capabilities": ["workspace_lifecycle", "native_files", "file_watch"],
                    },
                }
            if action == "host-export-client-key":
                return {"public_key": "ssh-ed25519 AAAA" + "C" * 40, "agent_ip": None}
            if action == "host-export-mount":
                if fail_mount:
                    raise RuntimeError("mount failed")
                return {"mounted": True, "reused": False, "fstype": "nfs4"}
            return {}

    repo = SimpleNamespace(get=lambda wid: host_row if wid == host_id else agent_row)
    service = SimpleNamespace(
        repository=repo,
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        channel_factory=FakeChannel,
        providers=lambda name: sprites_runtime,
        channels=SimpleNamespace(),
        check=AsyncMock(),
    )
    lc = WorkbenchLifecycle(service)

    with pytest.raises(PermissionError, match="project"):
        await lc.ensure_host_export_mounted({**agent_row, "project_id": "other"}, host_row=host_row)
    assert not host_controls and not agent_controls
    if fail_mount:
        with pytest.raises(RuntimeError, match="mount failed"):
            await lc.ensure_host_export_mounted(agent_row, host_row=host_row)
        sprites_runtime.revoke_host_export_grant.assert_awaited_once_with("ws-grant-123")
        assert host_controls[-1][0] == "host-export-revoke"
        assert host_controls[-1][1]["agent_id"] == agent_id
        return

    receipt = await lc.ensure_host_export_mounted(agent_row, host_row=host_row)
    assert receipt["transport"] == "sprites_internal"
    assert receipt["grant_id"] == "ws-grant-123"
    assert receipt["host_ip"] == f"workspace--{host_sprite}.sprite.internal"
    assert receipt["port"] == 2222
    sprites_runtime.ensure_host_export_grant.assert_awaited_once_with(
        agent_id, agent_row["resource"], host_row["resource"]
    )
    mount_call = next(p for a, p in agent_controls if a == "host-export-mount")
    assert mount_call["transport"] == "sprites_internal"
    assert mount_call["host_ip"] == f"workspace--{host_sprite}.sprite.internal"

    # Even when Host is paused, revoking the Agent MUST still revoke the platform ServiceGrant!
    host_row["state"] = "paused"
    agent_row["resource"]["host_export"] = receipt
    await lc.revoke_host_export_agent(agent_row)
    sprites_runtime.revoke_host_export_grant.assert_awaited_once_with("ws-grant-123")
