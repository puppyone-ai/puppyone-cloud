"""Unit tests for the pluggable multi-agent workspace collaboration topology router."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.config import Settings, settings
from src.platform.repository_policy import reset_policy_cache
from src.platform.sandbox.providers.fly.naming import workspace_app
from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider
from src.platform.workspace.collaboration import (
    PRE_AGENT_BACKUP_MESSAGE,
    AgentCollaborationRouter,
    FlyHostExportTopology,
    IsolatedBranchTopology,
    JuiceFsSharedTopology,
    SharedMachineTopology,
    WorkspaceMountSpec,
)
from src.platform.workspace.errors import WorkspaceError


def _set_policy(monkeypatch, name: str) -> None:
    monkeypatch.setattr(settings, "REPOSITORY_POLICY", name)
    monkeypatch.setattr(settings, "REPOSITORY_POLICY_FILE", "")
    reset_policy_cache()


def test_router_lists_all_tiers_and_resolves_precedence(monkeypatch):
    router = AgentCollaborationRouter()
    modes = router.list_modes()
    assert [m["mode"] for m in modes] == [
        "shared_machine",
        "fly_host_export",
        "juicefs_shared",
        "isolated_branch",
    ]
    assert [m["implemented"] for m in modes] == [True, True, False, True]

    monkeypatch.setattr(settings, "CLOUD_AGENT_COLLAB_MODE", "shared_machine")
    assert router.resolve().mode == "shared_machine"
    assert router.resolve("isolated_branch").mode == "isolated_branch"
    # Per-project override wins over explicit caller mode and deployment default.
    assert router.resolve("shared_machine", project_override="isolated_branch").mode == (
        "isolated_branch"
    )
    assert router.resolve(project_override="fly_host_export").mode == "fly_host_export"

    with pytest.raises(WorkspaceError) as exc:
        router.resolve("unknown_mode")
    assert exc.value.status_code == 422
    assert exc.value.code == "agent_collaboration_mode_invalid"


@pytest.mark.parametrize("mode", ["juicefs_shared"])
def test_unimplemented_tiers_fail_closed_on_require_ready(mode):
    router = AgentCollaborationRouter()
    with pytest.raises(WorkspaceError) as exc:
        router.require_ready(mode)
    assert exc.value.status_code == 503
    assert exc.value.detail == {"code": "agent_collaboration_mode_not_ready", "mode": mode}


def test_tier2_fly_host_export_is_ready_and_can_still_be_overridden():
    router = AgentCollaborationRouter()
    active = router.require_ready("fly_host_export")
    assert active.mode == "fly_host_export"
    assert active.isolated_compute_vm is True
    assert active.shared_live_files is True
    assert active.uses_agent_branch is False

    class CustomFlyHostExport(FlyHostExportTopology):
        def instructions_footer(self) -> str:
            return "custom tier2 footer"

    router.register(CustomFlyHostExport())
    assert router.require_ready("fly_host_export").instructions_footer() == "custom tier2 footer"


def test_mount_descriptors_across_all_four_topologies(monkeypatch):
    compute = {"id": "wb-agent", "project_id": "proj-alpha-1", "generation": "gen-a"}
    storage = {
        "id": "wb-shared",
        "project_id": "proj-alpha-1",
        "generation": "gen-s",
        "resource": {"app": "puppyone-ws", "resource_id": "mach-99"},
    }

    assert SharedMachineTopology().resolve_mount(compute, storage) == WorkspaceMountSpec(
        mode="local"
    )
    assert SharedMachineTopology().resolve_mount(compute, storage).worker_env() == {}
    assert IsolatedBranchTopology().resolve_mount(compute, storage).worker_env() == {}

    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_HOST_EXPORT_PROTOCOL", "nfs_ganesha")
    host_mount = FlyHostExportTopology().resolve_mount(compute, storage)
    assert host_mount.mode == "fly_host_export"
    assert host_mount.protocol == "nfs_ganesha"
    assert host_mount.worker_env() == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": "fly_host_export",
        "PUPPYONE_HOST_EXPORT_PROTOCOL": "nfs_ganesha",
        "PUPPYONE_HOST_EXPORT_TARGET": "mach-99.vm.puppyone-ws.internal",
    }
    with pytest.raises(WorkspaceError) as missing_host:
        FlyHostExportTopology().resolve_mount(compute, None)
    assert missing_host.value.code == "agent_collaboration_host_missing"

    # Sprites 2 Tier 2 host-export resolves to workspace--<host>.sprite.internal.
    sprites_storage = {
        "id": "wb-sprites-host",
        "project_id": "proj-alpha-1",
        "generation": "gen-sp",
        "binding": {
            "provider": "sprites",
            "profile": "base",
            "artifact": "ghcr.io/a/b@sha256:" + "a" * 64,
        },
        "resource": {
            "provider": "sprites",
            "resource_id": "pw-" + "1" * 32,
            "cluster": "p-abc123",
        },
    }
    sprites_mount = FlyHostExportTopology().resolve_mount(compute, sprites_storage)
    assert sprites_mount.worker_env() == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": "fly_host_export",
        "PUPPYONE_HOST_EXPORT_PROTOCOL": "nfs_ganesha",
        "PUPPYONE_HOST_EXPORT_TRANSPORT": "sprites_internal",
        "PUPPYONE_HOST_EXPORT_TARGET": f"workspace--pw-{'1' * 32}.sprite.internal",
    }

    monkeypatch.setattr(settings, "CLOUD_AGENT_JUICEFS_META_PREFIX", "staging")
    jfs_mount = JuiceFsSharedTopology().resolve_mount(compute, storage)
    assert jfs_mount.mode == "juicefs_shared"
    assert jfs_mount.target_path == "/workspace/repo"
    assert jfs_mount.worker_env() == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": "juicefs_shared",
        "PUPPYONE_JUICEFS_SCHEMA": "jfs_staging_proj_alpha_1",
        "PUPPYONE_JUICEFS_META_URL_FILE": "/run/puppyone-workbench/juicefs-meta.url",
    }

    # Windows bindings resolve target_path from GuestPlatform.repo_root.
    win_compute = {
        **compute,
        "binding": {"provider": "docker", "profile": "base", "platform": "windows"},
    }
    assert SharedMachineTopology().resolve_mount(win_compute, storage).target_path == (
        "C:\\workspace\\repo"
    )
    assert FlyHostExportTopology().resolve_mount(win_compute, storage).target_path == (
        "C:\\workspace\\repo"
    )
    assert JuiceFsSharedTopology().resolve_mount(win_compute, storage).target_path == (
        "C:\\workspace\\repo"
    )


def test_hosted_settings_validate_tier_prerequisites():
    base = {
        "_env_file": None,
        "APP_ENV": "staging",
        "SKIP_AUTH": False,
        "SERVICE_ROLE": "api",
        "JWT_SECRET": "a" * 40,
        "MCP_TOKEN_SECRET": "b" * 40,
        "INTERNAL_API_SECRET": "c" * 40,
        "ACCESS_CREDENTIAL_HASH_SECRET": "d" * 40,
        "NOTIFICATIONS_REDIS_URL": "redis://localhost:6379/0",
        "SANDBOX_TYPE": "e2b",
        "SANDBOX_REAPER_ENABLED": True,
        "CLOUD_AGENT_SANDBOX_PROVIDER": "fly",
        "CLOUD_AGENT_FLY_APP": "puppyone-ws",
        "CLOUD_AGENT_FLY_TOKEN": "tok-123",
        "CLOUD_AGENT_FLY_IMAGE": "registry.example/agent@sha256:" + "a" * 64,
        "CLOUD_AGENT_SPRITES_TOKEN": "spr-123",
        "CLOUD_AGENT_SPRITES_IMAGE": "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "b" * 64,
    }
    # Default Tier 1 works cleanly on Fly.
    assert Settings(**base).CLOUD_AGENT_COLLAB_MODE == "shared_machine"

    # Tier 2 requires Fly or Sprites provider in hosted environments.
    with pytest.raises(ValueError, match="fly_host_export"):
        Settings(
            **{
                **base,
                "CLOUD_AGENT_COLLAB_MODE": "fly_host_export",
                "CLOUD_AGENT_SANDBOX_PROVIDER": "e2b",
                "E2B_API_KEY": "e2b-key",
            }
        )
    assert (
        Settings(
            **{
                **base,
                "CLOUD_AGENT_COLLAB_MODE": "fly_host_export",
                "CLOUD_AGENT_SANDBOX_PROVIDER": "sprites",
            }
        ).CLOUD_AGENT_COLLAB_MODE
        == "fly_host_export"
    )
    assert (
        Settings(**{**base, "CLOUD_AGENT_COLLAB_MODE": "fly_host_export"}).CLOUD_AGENT_COLLAB_MODE
        == "fly_host_export"
    )

    # Tier 3 requires metadata schema prefix in hosted environments.
    with pytest.raises(ValueError, match="CLOUD_AGENT_JUICEFS_META_PREFIX"):
        Settings(**{**base, "CLOUD_AGENT_COLLAB_MODE": "juicefs_shared"})
    assert (
        Settings(
            **{
                **base,
                "CLOUD_AGENT_COLLAB_MODE": "juicefs_shared",
                "CLOUD_AGENT_JUICEFS_META_PREFIX": "staging",
            }
        ).CLOUD_AGENT_COLLAB_MODE
        == "juicefs_shared"
    )


@pytest.mark.asyncio
async def test_shared_machine_pre_agent_backup_checkpoints_dirty_default_workspace(monkeypatch):
    _set_policy(monkeypatch, "vm-only")
    row = {
        "id": "wb-1",
        "project_id": "proj-1",
        "is_default": True,
        "agent_registration_id": None,
        "state": "running",
        "unpublished_changes": True,
        "generation": "gen-1",
    }
    repo = SimpleNamespace(get=Mock(return_value=row), save_outcome=Mock())
    git = SimpleNamespace(snapshot=AsyncMock(return_value={"status": "saved", "tip": "a" * 40}))
    workspace = SimpleNamespace(repository=repo, git=git)

    result = await SharedMachineTopology().before_agent_session(
        workspace, {"workbench_id": "wb-1", "project_id": "proj-1", "access_grant_id": "g-1"}
    )
    assert result == {"status": "saved", "tip": "a" * 40}
    git.snapshot.assert_awaited_once_with(row, message=PRE_AGENT_BACKUP_MESSAGE)
    repo.save_outcome.assert_called_once_with(row, "saved", error=None, oid="a" * 40)

    # Clean workspace skips redundant snapshot.
    git.snapshot.reset_mock()
    row["unpublished_changes"] = False
    assert (
        await SharedMachineTopology().before_agent_session(
            workspace, {"workbench_id": "wb-1", "project_id": "proj-1"}
        )
        is None
    )
    git.snapshot.assert_not_awaited()

    # Transient snapshot failure logs and never blocks Agent admission.
    row["unpublished_changes"] = True
    git.snapshot.side_effect = RuntimeError("transient git error")
    assert (
        await SharedMachineTopology().before_agent_session(
            workspace, {"workbench_id": "wb-1", "project_id": "proj-1"}
        )
        is None
    )

    # Open repository policy disables automatic backup checkpoint.
    _set_policy(monkeypatch, "open")
    git.snapshot.reset_mock()
    assert (
        await SharedMachineTopology().before_agent_session(
            workspace, {"workbench_id": "wb-1", "project_id": "proj-1"}
        )
        is None
    )
    git.snapshot.assert_not_awaited()


@pytest.mark.asyncio
async def test_fly_provider_propagates_pluggable_mount_env_without_overriding_security_env(
    monkeypatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_TOKEN", "fly-test-token")
    sent = []

    class FakeClient:
        async def request(self, method, path, **kwargs):
            sent.append((method, path, kwargs.get("json")))
            return SimpleNamespace(
                status_code=200,
                content=b'{"id":"mach-1"}',
                text='{"id":"mach-1"}',
                raise_for_status=lambda: None,
                json=lambda: {"id": "mach-1"},
            )

    provider = FlyRuntimeProvider(client=FakeClient())
    wb_id = str(uuid4())
    gen_id = str(uuid4())
    host = SimpleNamespace(
        artifact="registry.example/agent@sha256:" + "a" * 64,
        internet_access=True,
        sandbox_features=("desktop",),
        workspace_mount_env={
            "PUPPYONE_WORKSPACE_MOUNT_MODE": "fly_host_export",
            "PUPPYONE_HOST_EXPORT_PROTOCOL": "sshfs",
            "PUPPYONE_TASK_INTERNET": "ignored-override",
            "NON_PUPPYONE_VAR": "dropped",
        },
        resource={
            "app": workspace_app(wb_id),
            "workbench_id": wb_id,
            "workbench_generation": gen_id,
            "project_id": "proj-1",
        },
    )
    await provider._create_machine(host, {"id": "vol-1", "region": "sin"})
    post_payload = sent[0][2]
    env = post_payload["config"]["env"]
    assert env["PUPPYONE_TASK_INTERNET"] == "open"
    assert env["PUPPYONE_SANDBOX_FEATURES"] == "desktop"
    assert env["PUPPYONE_WORKSPACE_MOUNT_MODE"] == "fly_host_export"
    assert env["PUPPYONE_HOST_EXPORT_PROTOCOL"] == "sshfs"
    assert "NON_PUPPYONE_VAR" not in env


def test_public_sandbox_reports_isolated_agent_sandboxes_from_project_mode(monkeypatch):
    from src.platform.access.adapters.api.workbench_router import public_sandbox

    monkeypatch.setattr(settings, "CLOUD_AGENT_COLLAB_MODE", "shared_machine")
    base_row = {
        "state": "running",
        "binding": {"provider": "fly", "profile": "base"},
        "sandbox_settings": {},
    }
    assert public_sandbox(base_row)["settings"]["isolated_agent_sandboxes"] is False
    assert (
        public_sandbox(base_row, collab_mode="fly_host_export")["settings"][
            "isolated_agent_sandboxes"
        ]
        is True
    )
    assert (
        public_sandbox({**base_row, "agent_collab_mode": "fly_host_export"})["settings"][
            "isolated_agent_sandboxes"
        ]
        is True
    )
    assert (
        public_sandbox(base_row, collab_mode="shared_machine")["settings"][
            "isolated_agent_sandboxes"
        ]
        is False
    )
    # Global default takes effect when the project has no override.
    monkeypatch.setattr(settings, "CLOUD_AGENT_COLLAB_MODE", "fly_host_export")
    assert public_sandbox(base_row)["settings"]["isolated_agent_sandboxes"] is True
    assert (
        public_sandbox(base_row, collab_mode="shared_machine")["settings"][
            "isolated_agent_sandboxes"
        ]
        is False
    )


@pytest.mark.asyncio
async def test_set_sandbox_settings_isolated_agent_sandboxes_toggle_and_authorization(monkeypatch):
    from fastapi import HTTPException

    from src.platform.access.adapters.api.workbench_router import (
        SandboxSettings,
        public_sandbox,
    )
    from src.platform.access.adapters.api.workbench_router import (
        set_sandbox_settings as set_sandbox_route,
    )
    from src.platform.access.adapters.api.workbench_router import (
        status as status_route,
    )
    from src.platform.workspace.service import WorkbenchService
    from src.shared_types.grants import ProjectAction

    monkeypatch.setattr(settings, "CLOUD_AGENT_COLLAB_MODE", "shared_machine")
    row = {
        "id": str(uuid4()),
        "user_id": "admin-1",
        "project_id": "proj-1",
        "state": "running",
        "generation": str(uuid4()),
        "target_ref": "refs/heads/workspace",
        "is_default": True,
        "workbench_kind": "project_host",
        "agent_registration_id": None,
        "owner_deleted_at": None,
        "binding": {"provider": "fly", "profile": "base", "artifact": "img"},
        "sandbox_settings": {},
    }
    personal_row = {
        "id": str(uuid4()),
        "user_id": "admin-1",
        "project_id": "proj-1",
        "state": "running",
        "generation": str(uuid4()),
        "target_ref": "refs/heads/workspace",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "host_workbench_id": row["id"],
        "collaboration_mode": "fly_host_export",
        "agent_registration_id": None,
        "owner_deleted_at": None,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img"},
        "sandbox_settings": {},
    }
    state = {"collab_mode": None, "sandbox_calls": [], "collab_calls": []}

    repo = SimpleNamespace(
        context=lambda user, project: {
            "facts": {"user": user},
            "revision": {"v": 1},
            "workbench": row,
        },
        default=lambda user, project, rev: row,
        personal_agent_get=lambda user, project: personal_row if user == "admin-1" else None,
        personal_agent=lambda user, project: {**personal_row, "user_id": user},
        project_collab_mode=lambda project: state["collab_mode"],
        set_project_collab_mode=lambda project, mode: (
            state["collab_calls"].append((project, mode)),
            state.__setitem__("collab_mode", mode),
            mode,
        )[2],
        set_sandbox_settings=lambda r, value, rev, **kw: (
            state["sandbox_calls"].append((r["id"], value)),
            {**r, "sandbox_settings": value},
        )[1],
    )

    def authorize_facts(facts, project, user, action):
        if action == ProjectAction.PROJECT_MANAGE and user != "admin-1":
            raise HTTPException(status_code=403, detail="forbidden")
        return SimpleNamespace(org_id="org-1")

    service = WorkbenchService(
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        repository=repo,
        authorization=SimpleNamespace(authorize_facts=authorize_facts),
    )

    service.desktop_entitled = AsyncMock(return_value=(True, "paid_plan"))

    # Non-admin Editor cannot toggle project-wide isolated Agent sandboxes.
    with pytest.raises(HTTPException) as denied:
        await service.set_sandbox_settings("editor-1", "proj-1", {"isolated_agent_sandboxes": True})
    assert denied.value.status_code == 403
    assert state["collab_calls"] == []
    assert state["sandbox_calls"] == []

    # Invalid non-boolean value fails closed with 422.
    with pytest.raises(WorkspaceError) as bad:
        await service.set_sandbox_settings("admin-1", "proj-1", {"isolated_agent_sandboxes": "yes"})
    assert bad.value.status_code == 422

    # Admin enables Tier 2 via PUT /workbench/sandbox without mutating cloud_workbenches.sandbox_settings.
    resp = await set_sandbox_route(
        "proj-1",
        SandboxSettings(isolated_agent_sandboxes=True),
        user=SimpleNamespace(user_id="admin-1"),
        service=service,
    )
    assert resp["settings"]["isolated_agent_sandboxes"] is True
    assert state["collab_calls"] == [("proj-1", "fly_host_export")]
    assert state["sandbox_calls"] == []

    # GET /workbench reflects the persisted Tier 2 setting.
    service.opening = SimpleNamespace(status=AsyncMock(return_value=(row, None)))
    status_resp = await status_route(
        "proj-1",
        SimpleNamespace(headers={}),
        wait_seconds=0,
        user=SimpleNamespace(user_id="admin-1"),
        service=service,
    )
    assert status_resp["workspace"]["sandbox"]["settings"]["isolated_agent_sandboxes"] is True

    # Combined update writes project collaboration mode and caller's Personal Agent sandbox_settings.
    combined = await service.set_sandbox_settings(
        "admin-1",
        "proj-1",
        {"desktop": True, "isolated_agent_sandboxes": False},
    )
    assert state["collab_calls"][-1] == ("proj-1", "shared_machine")
    assert state["sandbox_calls"] == [(personal_row["id"], {"desktop": True})]
    assert public_sandbox(combined)["settings"] == {
        "desktop": True,
        "isolated_agent_sandboxes": False,
    }


@pytest.mark.asyncio
async def test_hosted_ssh_meters_shared_machine_external_agent_commands_without_double_billing():
    from contextlib import asynccontextmanager

    from src.exceptions import AppException, ErrorCode
    from src.platform.access.adapters.ssh.hosted import HostedSshAccess, SshSession

    wb_shared = {
        "id": str(uuid4()),
        "project_id": "proj-1",
        "user_id": "user-1",
        "generation": str(uuid4()),
        "state": "running",
        "is_default": True,
        "agent_registration_id": None,
        "collaboration_mode": "shared_machine",
    }
    wb_tier2 = {
        **wb_shared,
        "id": str(uuid4()),
        "is_default": False,
        "agent_registration_id": str(uuid4()),
        "host_workbench_id": wb_shared["id"],
        "collaboration_mode": "fly_host_export",
    }
    rows = {wb_shared["id"]: wb_shared, wb_tier2["id"]: wb_tier2}

    billing = SimpleNamespace(
        start_session=AsyncMock(side_effect=lambda *, audit_context: audit_context["run_id"]),
        finish_session=AsyncMock(return_value=True),
        cancel_session=AsyncMock(return_value=None),
    )
    workspace = SimpleNamespace(
        repository=SimpleNamespace(get=lambda wid: rows.get(wid)),
        billing=billing,
    )

    fail_connect = False

    @asynccontextmanager
    async def fake_open(conn_id, user, project, workbench, generation, *, session=None):
        if fail_connect:
            raise RuntimeError("ssh_connect_failed")
        yield ({"id": conn_id}, SimpleNamespace())

    access = HostedSshAccess(
        workspace=workspace,
        grants=SimpleNamespace(),
        connections=SimpleNamespace(open=fake_open),
        config=SimpleNamespace(public_host="ssh.example", public_port=22, public_host_key=""),
    )
    access.resume = AsyncMock(return_value=None)
    access._ensure_fly_host_ready = AsyncMock(return_value=None)

    # 1. Tier 1 delegated command -> reserves & settles as "external_agent".
    shared_session = SshSession(
        id=str(uuid4()),
        grant={
            "user_id": "user-1",
            "project_id": "proj-1",
            "workbench_id": wb_shared["id"],
            "generation": wb_shared["generation"],
            "access_grant_id": str(uuid4()),
        },
        may_wake=True,
    )
    async with access.open(shared_session):
        pass
    assert billing.start_session.await_count == 1
    ctx = billing.start_session.await_args.kwargs["audit_context"]
    assert ctx["source"] == "external_agent"
    assert ctx["run_id"].startswith("external-agent-cmd:")
    assert ctx["project_id"] == "proj-1"
    billing.finish_session.assert_awaited_once_with(ctx["run_id"], retry=True)
    billing.cancel_session.assert_not_awaited()

    # 2. Tier 1 shell connection failure -> cancels reservation instead of settling.
    billing.start_session.reset_mock()
    billing.finish_session.reset_mock()
    billing.cancel_session.reset_mock()
    fail_connect = True
    with pytest.raises(RuntimeError, match="ssh_connect_failed"):
        async with access.open(shared_session):
            pass
    billing.cancel_session.assert_awaited_once()
    billing.finish_session.assert_not_awaited()
    fail_connect = False

    # 3. Tier 2 dedicated Agent VM -> skipped (VM epoch already meters as external_agent).
    billing.start_session.reset_mock()
    billing.finish_session.reset_mock()
    billing.cancel_session.reset_mock()
    tier2_session = SshSession(
        id=str(uuid4()),
        grant={
            "user_id": "user-1",
            "project_id": "proj-1",
            "workbench_id": wb_tier2["id"],
            "generation": wb_tier2["generation"],
            "access_grant_id": str(uuid4()),
        },
        may_wake=True,
    )
    async with access.open(tier2_session):
        pass
    billing.start_session.assert_not_awaited()
    billing.finish_session.assert_not_awaited()

    # 4. Owner non-delegated SSH session -> skipped (human workspace session).
    owner_session = SshSession(
        id=str(uuid4()),
        grant={
            "user_id": "user-1",
            "project_id": "proj-1",
            "workbench_id": wb_shared["id"],
            "generation": wb_shared["generation"],
        },
        may_wake=True,
    )
    async with access.open(owner_session):
        pass
    billing.start_session.assert_not_awaited()

    # 5. Required mode 402/403 refusal maps cleanly to workbench_plan_required.
    billing.start_session.side_effect = AppException(
        code=ErrorCode.FORBIDDEN, status_code=402, message="Out of runtime credits"
    )
    with pytest.raises(WorkspaceError) as denied:
        async with access.open(shared_session):
            pass
    assert denied.value.status_code == 402
    assert denied.value.code == "workbench_plan_required"
