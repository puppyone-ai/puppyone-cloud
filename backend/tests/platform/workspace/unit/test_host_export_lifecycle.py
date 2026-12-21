"""Unit tests for Tier 2 (fly_host_export) lifecycle, networking, mount, pause & revocation."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.platform.access.adapters.ssh.hosted import HostedSshAccess
from src.platform.repository_policy import reset_policy_cache
from src.platform.workspace.collaboration import PRE_AGENT_BACKUP_MESSAGE, HostExportTopology
from src.platform.workspace.execution.runtime_contract import FILE_PROTOCOL, RUNTIME_PROTOCOL

VALID_RUNTIME = {
    "runtime_protocol": RUNTIME_PROTOCOL,
    "file_protocol": FILE_PROTOCOL,
    "capabilities": ["workspace_lifecycle", "native_files", "file_watch", "workspace_shell"],
    "build_id": "a" * 64,
}


def _set_policy(monkeypatch, name: str) -> None:
    monkeypatch.setattr(settings, "REPOSITORY_POLICY", name)
    monkeypatch.setattr(settings, "REPOSITORY_POLICY_FILE", "")
    reset_policy_cache()


@pytest.mark.asyncio
async def test_tier2_before_agent_session_checkpoints_project_host_workspace(monkeypatch):
    _set_policy(monkeypatch, "vm-only")
    host_row = {
        "id": "wb-host",
        "project_id": "proj-1",
        "is_default": True,
        "agent_registration_id": None,
        "state": "running",
        "unpublished_changes": True,
    }
    agent_row = {
        "id": "wb-agent",
        "project_id": "proj-1",
        "is_default": False,
        "agent_registration_id": "reg-1",
        "collaboration_mode": "fly_host_export",
        "host_workbench_id": "wb-host",
    }
    repo = SimpleNamespace(
        get=Mock(side_effect=lambda wid: agent_row if wid == "wb-agent" else host_row),
        save_outcome=Mock(),
    )
    git = SimpleNamespace(snapshot=AsyncMock(return_value={"status": "saved", "tip": "b" * 40}))
    workspace = SimpleNamespace(repository=repo, git=git)

    res = await HostExportTopology().before_agent_session(
        workspace, {"workbench_id": "wb-agent", "project_id": "proj-1", "access_grant_id": "g-1"}
    )
    assert res == {"status": "saved", "tip": "b" * 40}
    git.snapshot.assert_awaited_once_with(host_row, message=PRE_AGENT_BACKUP_MESSAGE)


@pytest.mark.asyncio
async def test_hosted_ssh_wakes_project_host_before_tier2_agent_vm():
    host_row = {
        "id": "wb-host",
        "project_id": "proj-1",
        "user_id": "owner-1",
        "state": "paused",
        "open_requested": False,
        "owner_deleted_at": None,
    }
    agent_row = {
        "id": "wb-agent",
        "project_id": "proj-1",
        "user_id": "owner-1",
        "actor_user_id": "owner-1",
        "state": "retired",
        "collaboration_mode": "fly_host_export",
        "host_workbench_id": "wb-host",
    }
    started_order = []

    async def fake_ensure_running(actor, row):
        started_order.append(row["id"])
        return {**row, "state": "running"}

    workspace = SimpleNamespace(
        repository=SimpleNamespace(get=Mock(return_value=host_row)),
        ensure_running=AsyncMock(side_effect=fake_ensure_running),
    )
    links = SimpleNamespace(workspace=AsyncMock(return_value=agent_row))
    access = HostedSshAccess(workspace, grants=SimpleNamespace(), connections=SimpleNamespace(), agent_links=links)

    await access.start_agent_workspace("conn-1")
    assert started_order == ["wb-host", "wb-agent"]
