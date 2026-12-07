"""Unit tests for shared project default workspace admission across members."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from src.platform.agent.runtime.control.shared_tasks import SharedTasks
from src.platform.workspace.connections import WorkspaceConnections
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.screen import ScreenTickets, WorkspaceScreen
from src.platform.workspace.service import WorkbenchAdmission, WorkbenchService


def _shared_row(**overrides) -> dict:
    row = {
        "id": str(uuid4()),
        "user_id": "user-a",
        "project_id": "proj-1",
        "name": "Workspace",
        "target_ref": "refs/heads/workspace",
        "is_default": True,
        "agent_registration_id": None,
        "owner_deleted_at": None,
        "state": "running",
        "generation": str(uuid4()),
        "compute_epoch": 1,
        "binding": {"provider": "docker", "artifact": "pinned", "profile": "default"},
        "resource": {"provider": "docker", "resource_id": "vm-1", "allocation_pending": False},
        "sandbox_settings": {},
    }
    row.update(overrides)
    return row


def _personal_row(user_id="user-b", **overrides) -> dict:
    row = _shared_row(
        user_id=user_id,
        is_default=False,
        workbench_kind="personal_agent",
        collaboration_mode="fly_host_export",
        host_workbench_id=str(uuid4()),
        binding={"provider": "docker", "artifact": "pinned", "profile": "personal_agent"},
    )
    row.update(overrides)
    return row


def test_admission_routes_members_to_own_personal_agent_and_blocks_foreign_or_host_execution():
    shared = _shared_row(workbench_kind="project_host")
    personal_a = _personal_row(user_id="user-a", host_workbench_id=shared["id"])
    personal_b = _personal_row(user_id="user-b", host_workbench_id=shared["id"])
    automation = _shared_row(user_id="user-b", is_default=False, workbench_kind="project_host")
    external = _shared_row(is_default=False, agent_registration_id=str(uuid4()))
    other_project = _personal_row(user_id="user-b", project_id="proj-2")
    rows = {r["id"]: r for r in (shared, personal_a, personal_b, automation, external, other_project)}
    personal_by_user = {"user-a": personal_a, "user-b": personal_b}

    repo = SimpleNamespace(
        default=lambda user, project, rev: shared,
        personal_agent=lambda user, project: personal_by_user.get(user),
        get=lambda identity: rows.get(identity),
    )
    admission = WorkbenchAdmission(repository=repo, authorization=SimpleNamespace())
    ctx_b = SimpleNamespace(user_id="user-b", project_id="proj-1", policy={"revision": {"v": 1}})

    # Implicit admission and legacy Host VM ID both route transparently to caller's own Personal Agent VM.
    assert admission.admit(ctx_b)["id"] == personal_b["id"]
    assert admission.admit(ctx_b, shared["id"])["id"] == personal_b["id"]
    assert admission.admit(ctx_b, personal_b["id"])["id"] == personal_b["id"]

    # Another member's Personal Agent VM, external-agent, and cross-project workbenches remain blocked (404).
    for denied in (personal_a, external, other_project):
        with pytest.raises(WorkspaceError) as exc:
            admission.admit(ctx_b, denied["id"])
        assert exc.value.status_code == 404

    # Non-interactive automation workbenches are refused with 409 interactive_workspace_required.
    with pytest.raises(WorkspaceError) as auto_exc:
        admission.admit(ctx_b, automation["id"])
    assert auto_exc.value.status_code == 409
    assert auto_exc.value.detail["code"] == "interactive_workspace_required"


@pytest.mark.asyncio
async def test_service_check_and_sandbox_settings_scope_desktop_to_personal_agent():
    shared = _shared_row(workbench_kind="project_host")
    personal_a = _personal_row(user_id="user-a", host_workbench_id=shared["id"])
    personal_b = _personal_row(user_id="user-b", host_workbench_id=shared["id"])
    personal_by_user = {"user-a": personal_a, "user-b": personal_b}
    context_calls = []
    settings_calls = []

    repo = SimpleNamespace(
        context=lambda user, project: {
            "facts": {"user": user},
            "revision": {"v": 1},
            "workbench": shared,
        },
        get=lambda identity: shared,
        personal_agent=lambda user, project: personal_by_user[user],
        personal_agent_get=lambda user, project: personal_by_user.get(user),
        set_sandbox_settings=lambda row, value, revision, **kw: (
            settings_calls.append((row["id"], value, kw)),
            {**row, "sandbox_settings": value},
        )[1],
    )
    auth = SimpleNamespace(
        authorize_facts=lambda facts, project, user, action: (
            context_calls.append((user, project, action)),
            SimpleNamespace(org_id="org-1"),
        )[1]
    )
    service = WorkbenchService(
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(check_session=AsyncMock()),
        repository=repo,
        authorization=auth,
    )

    await service.check(shared, user="user-b")
    assert context_calls[-1][0] == "user-b"

    # Each member's desktop/screen settings target strictly their own Personal Agent VM.
    await service.set_sandbox_settings("user-b", "proj-1", {"desktop": True})
    assert settings_calls[-1] == (personal_b["id"], {"desktop": True}, {})

    await service.set_sandbox_settings("user-a", "proj-1", {"desktop": True})
    assert settings_calls[-1] == (personal_a["id"], {"desktop": True}, {})


@pytest.mark.asyncio
async def test_lifecycle_request_allows_member_on_shared_default_and_blocks_personal():
    shared = _shared_row(state="paused")
    personal = _shared_row(state="paused", is_default=False)
    open_calls = []

    repo = SimpleNamespace(
        context=lambda user, project: {
            "facts": {"user": user},
            "revision": {"v": 1},
            "workbench": shared,
        },
        default=lambda user, project, rev: shared,
        request_open=lambda row, binding, revision, pool, **kw: (
            open_calls.append((row["id"], kw)),
            {**row, "open_requested": True},
        )[1],
    )
    auth = SimpleNamespace(
        authorize_facts=lambda facts, project, user, action: SimpleNamespace(org_id="org-1")
    )
    provider = SimpleNamespace(
        name="docker",
        artifact=lambda row: "pinned",
        capabilities=SimpleNamespace(streams=()),
    )
    service = WorkbenchService(
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        repository=repo,
        authorization=auth,
        providers=lambda name=None: provider,
    )
    service.lifecycle.preflight = AsyncMock(return_value=provider)

    result = await service.request_open("user-b", "proj-1")
    assert result["open_requested"] is True
    assert open_calls[-1] == (shared["id"], {"user": "user-b"})

    with pytest.raises(PermissionError):
        await service.request_open("user-b", "proj-1", row=personal)


@pytest.mark.asyncio
async def test_connections_authorize_and_open_forward_member_user():
    shared = _shared_row()
    external = _shared_row(is_default=False, agent_registration_id=str(uuid4()))
    check_calls = []
    reserve_calls = []

    class FakeShell:
        def __init__(self, conn):
            self.conn = conn

        async def connect(self, handle):
            return None

        async def stop(self):
            return None

        async def close(self):
            return None

    workspace = SimpleNamespace(
        context=lambda user, project, action: (
            {"revision": {"v": 1}, "workbench": shared},
            SimpleNamespace(org_id="org-1"),
        ),
        repository=SimpleNamespace(get=lambda wid: external if wid == external["id"] else shared),
        check=AsyncMock(side_effect=lambda row, **kw: check_calls.append((row["id"], kw))),
        connection=AsyncMock(return_value="ssh-handle"),
    )
    conn_repo = SimpleNamespace(
        reserve=lambda identity, row, revision, session=None, **kw: (
            reserve_calls.append((identity, row["id"], kw)),
            {"id": identity, "workbench_id": row["id"], "generation": row["generation"]},
        )[1],
        update=MagicMock(return_value={"state": "stopping"}),
    )
    connections = WorkspaceConnections(
        workspace=workspace, repository=conn_repo, shell_factory=FakeShell
    )

    conn_id = str(uuid4())
    async with connections.open(conn_id, "user-b", "proj-1", shared["id"], shared["generation"]):
        pass
    assert check_calls == [(shared["id"], {"user": "user-b"})]
    assert reserve_calls == [(conn_id, shared["id"], {"user": "user-b"})]

    with pytest.raises(WorkspaceError) as exc:
        await connections.authorize("user-b", "proj-1", external["id"], external["generation"])
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_screen_ticket_binds_and_rechecks_viewing_member_personal_agent(monkeypatch):
    shared = _shared_row(workbench_kind="project_host")
    personal_b = _personal_row(user_id="user-b", host_workbench_id=shared["id"])
    context_users = []

    service = SimpleNamespace(
        context=lambda user, project, action: (
            context_users.append(user),
            ({"revision": {"v": 1}, "workbench": shared}, SimpleNamespace(org_id="org-1")),
        )[1],
        repository=SimpleNamespace(
            personal_agent_get=lambda user, project: personal_b if user == "user-b" else None
        ),
        connection=AsyncMock(return_value="handle"),
    )
    tickets = ScreenTickets(secret="test-screen-secret")
    screen = WorkspaceScreen(service=service, tickets=tickets)
    monkeypatch.setattr(
        "src.platform.workspace.screen.screen_feature",
        lambda row: {"id": "screen_stream", "enabled": True, "preview": False, "transport": "vnc"},
    )
    monkeypatch.setattr(
        "src.platform.workspace.screen.runtime_provider",
        lambda name: SimpleNamespace(capabilities=SimpleNamespace(streams=("screen",))),
    )

    issued = await screen.session("user-b", "proj-1")
    row, ctx = await screen.admit("proj-1", issued["ticket"])
    assert row["id"] == personal_b["id"]
    assert ctx["user_id"] == "user-b"
    assert context_users == ["user-b", "user-b"]


@pytest.mark.asyncio
async def test_shared_tasks_admits_owner_personal_agent_and_blocks_project_host_and_foreign():
    shared = _shared_row(workbench_kind="project_host")
    personal_a = _personal_row(user_id="user-a", host_workbench_id=shared["id"])
    personal_b = _personal_row(user_id="user-b", host_workbench_id=shared["id"])
    rows = {shared["id"]: shared, personal_a["id"]: personal_a, personal_b["id"]: personal_b}
    repo = SimpleNamespace(workbench=lambda wid: rows.get(wid))
    tasks = SharedTasks(repository=repo, owner=SimpleNamespace())

    # Member's own Personal Agent VM is admitted for Cloud Pi execution.
    admitted = await tasks.workbench(
        {"workbench_id": personal_b["id"], "user_id": "user-b", "project_id": "proj-1"}
    )
    assert admitted["id"] == personal_b["id"]

    # Project Host VM NEVER runs any Agent Harness (not even for its creator).
    with pytest.raises(PermissionError):
        await tasks.workbench(
            {"workbench_id": shared["id"], "user_id": "user-a", "project_id": "proj-1"}
        )

    # Another member's Personal Agent VM is strictly refused.
    with pytest.raises(PermissionError):
        await tasks.workbench(
            {"workbench_id": personal_a["id"], "user_id": "user-b", "project_id": "proj-1"}
        )


@pytest.mark.asyncio
async def test_shared_tasks_admits_sprites_v1_single_host_and_checks_acting_member():
    digest = "sha256:" + "a" * 64
    sprites_v1_host = _shared_row(
        workbench_kind="project_host",
        binding={
            "provider": "sprites",
            "profile": "desktop",
            "artifact": digest,
            "api_version": "v1",
        },
        resource={
            "provider": "sprites",
            "resource_id": "pw-test1234",
            "project_id": "proj-1",
            "workbench_id": "placeholder",
            "workbench_generation": "placeholder",
            "image_id": digest,
            "api_version": "v1",
            "allocation_pending": False,
        },
    )
    sprites_v1_host["resource"]["workbench_id"] = sprites_v1_host["id"]
    sprites_v1_host["resource"]["workbench_generation"] = sprites_v1_host["generation"]

    fly_host = _shared_row(
        workbench_kind="project_host",
        binding={"provider": "fly", "profile": "base", "artifact": "img@sha256:" + "b" * 64},
    )
    sprites_v2_host = _shared_row(
        workbench_kind="project_host",
        binding={
            "provider": "sprites",
            "profile": "base",
            "artifact": "ghcr.io/puppyone-ai/agent@sha256:" + "c" * 64,
            "api_version": "v2",
        },
    )
    rows = {r["id"]: r for r in (sprites_v1_host, fly_host, sprites_v2_host)}

    run_id = str(uuid4())
    exec_id = str(uuid4())
    check_calls = []
    connected_workers = []

    class FakeWorker:
        def __init__(self, execution_id, project_id, *, workbench_id, generation, task_uid, **kw):
            self.task_execution_id = execution_id
            self.project_id = project_id
            self.workbench_id = workbench_id
            self.generation = generation
            self.task_uid = task_uid
            self.provider = kw.get("provider")
            self.artifact = kw.get("artifact")
            self.resource = None
            self.restore_point = None
            self.stopped = False

        async def connect(self, resource, *, sandbox=None):
            self.resource = dict(resource)
            connected_workers.append((self, sandbox))

        async def stop(self):
            self.stopped = True

    def acquire_rpc(run, generation):
        bound_resource = {
            **sprites_v1_host["resource"],
            "task_execution_id": run["execution_id"],
            "task_uid": 20000,
            "task_run_id": run["id"],
            "task_fence": run["fence"],
        }
        return {
            "execution_id": run["execution_id"],
            "run_id": run["id"],
            "workbench_id": sprites_v1_host["id"],
            "generation": generation,
            "fence": run["fence"],
            "task_uid": 20000,
            "resource": bound_resource,
        }

    released_calls = []
    repo = SimpleNamespace(
        workbench=lambda wid: rows.get(wid),
        acquire=acquire_rpc,
        active=lambda run: [acquire_rpc(run, sprites_v1_host["generation"])],
        released=lambda run, bound: released_calls.append(bound["execution_id"]),
    )
    owner = SimpleNamespace(
        check=AsyncMock(side_effect=lambda row, **kw: check_calls.append((row["id"], kw))),
        connection=AsyncMock(return_value="sprites-conn"),
        ensure_running=AsyncMock(),
    )
    tasks = SharedTasks(repository=repo, owner=owner, worker_factory=FakeWorker)

    # Fly and Sprites v2 Project Hosts remain strictly forbidden.
    for forbidden in (fly_host, sprites_v2_host):
        with pytest.raises(PermissionError, match="ownership mismatch"):
            await tasks.workbench(
                {"workbench_id": forbidden["id"], "user_id": "user-a", "project_id": "proj-1"}
            )

    # Cross-project Sprites v1 access remains strictly forbidden.
    with pytest.raises(PermissionError, match="ownership mismatch"):
        await tasks.workbench(
            {"workbench_id": sprites_v1_host["id"], "user_id": "user-a", "project_id": "proj-2"}
        )

    # Owner and non-owner project member are admitted on Sprites v1 single-host.
    owner_admitted = await tasks.workbench(
        {"workbench_id": sprites_v1_host["id"], "user_id": "user-a", "project_id": "proj-1"}
    )
    assert owner_admitted["id"] == sprites_v1_host["id"]

    member_run = {
        "id": run_id,
        "execution_id": exec_id,
        "fence": 1,
        "workbench_id": sprites_v1_host["id"],
        "user_id": "user-b",
        "project_id": "proj-1",
    }
    worker, value = await tasks.acquire(
        member_run,
        {"base": {"target_ref": "refs/heads/workspace"}, "recovery": None},
    )
    assert value["workbench"] == {
        "id": sprites_v1_host["id"],
        "generation": sprites_v1_host["generation"],
    }
    assert connected_workers[-1][1] == "sprites-conn"
    assert check_calls[-1] == (sprites_v1_host["id"], {"user": "user-b"})

    # Periodic heartbeat check() also re-authorizes the acting member, not just row owner.
    await tasks.check()
    assert check_calls[-1] == (sprites_v1_host["id"], {"user": "user-b"})

    # Close cleanly stops and releases the task without failing ownership checks.
    await tasks.close(member_run, worker)
    assert worker.stopped is True
    assert released_calls == [exec_id]


@pytest.mark.asyncio
async def test_runner_gates_sprites_v1_desktop_enabled_on_lazy_installation(monkeypatch):
    from src.platform.agent.runtime.control.runner import RunSupervisor

    digest = "sha256:" + "d" * 64
    v1_row = _shared_row(
        workbench_kind="project_host",
        binding={
            "provider": "sprites",
            "profile": "desktop",
            "artifact": digest,
            "api_version": "v1",
        },
        resource={
            "provider": "sprites",
            "resource_id": "pw-lazy1234",
            "image_id": digest,
            "api_version": "v1",
            "allocation_pending": False,
        },
    )

    async def _run_with_installed(installed_result: bool) -> dict:
        started_configs: list[dict] = []

        class FakeWorker:
            def __init__(self):
                self.resource = {
                    **v1_row["resource"],
                    "workbench_id": v1_row["id"],
                    "workbench_generation": v1_row["generation"],
                    "task_execution_id": str(uuid4()),
                    "task_uid": 20000,
                }
                self.runtime = SimpleNamespace(
                    is_desktop_installed=AsyncMock(return_value=installed_result)
                )

            async def stop(self):
                return None

        worker = FakeWorker()
        shared_tasks = SimpleNamespace(
            row=v1_row,
            workbench=AsyncMock(return_value=v1_row),
            close=AsyncMock(),
            acquire=AsyncMock(
                return_value=(
                    worker,
                    {
                        "base": {"target_ref": "refs/heads/workspace"},
                        "workspace": {"target_ref": "refs/heads/workspace"},
                        "workbench": {"id": v1_row["id"], "generation": v1_row["generation"]},
                        "recovery": None,
                        "reason": "prepared",
                        "entries": [],
                        "leaf_id": None,
                        "version": 2,
                        "pi_version": "0.85.1",
                    },
                )
            ),
            check=AsyncMock(),
        )

        class _StopAfterStart(Exception):
            pass

        async def _capture_start(_worker, cfg):
            started_configs.append(cfg)
            raise _StopAfterStart()

        loop = SimpleNamespace(
            initial_state=lambda: {
                "version": 2,
                "pi_version": "0.85.1",
                "entries": None,
                "leaf_id": None,
            },
            begin_run=lambda v: {"run_entry_start": 0},
            checkpoint=lambda v: {
                "version": 2,
                "pi_version": "0.85.1",
                "entries": [],
                "leaf_id": None,
            },
            start=AsyncMock(side_effect=_capture_start),
        )
        run = {
            "id": str(uuid4()),
            "execution_id": str(uuid4()),
            "fence": 1,
            "user_id": "user-a",
            "project_id": "proj-1",
            "workbench_id": v1_row["id"],
            "state": "running",
            "checkpoint": None,
            "publication": None,
            "billing_run_id": None,
            "prompt": "hello",
            "snapshot": {},
            "policy": {"model": "test", "readonly": False, "workbench_target_ref": "refs/heads/workspace"},
            "_execution": {"context": {}, "tools": [], "executions": [], "previous": None, "run": {}},
        }
        repo = SimpleNamespace(
            start_execution=lambda r, **kw: {"run": r, "status": {}},
            write=lambda r, *a, **kw: r,
        )
        admission = SimpleNamespace(
            evaluate=lambda ctx, u, p: SimpleNamespace(grant=SimpleNamespace(org_id="org-1"))
        )
        publication = SimpleNamespace(
            capture=lambda r, g: {
                "base": {"target_ref": "refs/heads/workspace"},
                "workspace": {"target_ref": "refs/heads/workspace"},
                "reason": "prepared",
                "recovery": None,
            }
        )
        billing = SimpleNamespace(
            ensure_session=AsyncMock(return_value=None),
            check_session=AsyncMock(),
        )
        filesystem = SimpleNamespace(prepare=AsyncMock(return_value=None))
        checkpoints = SimpleNamespace(save=AsyncMock(return_value={"id": "cp-1"}))

        supervisor = RunSupervisor(
            repo,
            admission,
            publication,
            None,
            billing,
            loop=loop,
            execution=SimpleNamespace(),
            filesystem=filesystem,
            checkpoints=checkpoints,
            worker_factory=None,
            worker_lifecycle=SimpleNamespace(),
            shared_tasks=shared_tasks,
        )
        supervisor.run = run
        supervisor.check = AsyncMock(return_value=SimpleNamespace(org_id="org-1"))
        monkeypatch.setattr(
            "src.platform.agent.runtime.control.runner.check_desktop_entitled",
            AsyncMock(return_value=(True, "paid")),
        )
        with pytest.raises(_StopAfterStart):
            await supervisor.execute()
        worker.runtime.is_desktop_installed.assert_awaited_once_with(worker)
        return started_configs[0]

    assert (await _run_with_installed(False))["desktop_enabled"] is False
    assert (await _run_with_installed(True))["desktop_enabled"] is True
