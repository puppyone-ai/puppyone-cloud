"""Compute is replaceable, the disk is the workspace, and deletion means deletion.

Lifecycle decisions use fakes. SQL fences have separate PostgreSQL contract tests.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.platform.sandbox import WorkerLost, WorkspaceDiskLost, WorkspaceUnavailable
from src.platform.workspace.lifecycle import WorkbenchLifecycle

IMAGE = "registry.fly.io/app@sha256:" + "a" * 64


def resource(**overrides):
    value = dict(
        provider="sprites_v2",
        app="app",
        resource_id="machine-lost",
        project_id="project",
        workbench_id=str(uuid4()),
        workbench_generation=str(uuid4()),
        volume_id="disk-one",
        image_id=IMAGE,
        allocation_pending=False,
    )
    value.update(overrides)
    return value


def owner(rows=(), **repository):
    repo = Mock(**repository)
    repo.due.return_value = list(rows)
    runtime = SimpleNamespace(destroy_workspace=AsyncMock(), aclose=AsyncMock())
    service = SimpleNamespace(
        repository=repo,
        authorization=Mock(),
        context=Mock(),
        transport=Mock(),
        filesystem=Mock(),
        billing=SimpleNamespace(
            finish_session=AsyncMock(return_value=True),
            ensure_session=AsyncMock(),
            check_session=AsyncMock(),
            detach_session=AsyncMock(),
        ),
        channel_factory=Mock(return_value=SimpleNamespace(runtime=runtime)),
        providers=Mock(),
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
    )
    lifecycle = WorkbenchLifecycle(service)
    lifecycle.preflight = AsyncMock(return_value=SimpleNamespace(name="sprites_v2"))
    return lifecycle, repo, runtime


def deleted_row(**overrides):
    row = dict(
        id="workspace",
        generation="generation",
        version=3,
        compute_epoch=1,
        state="retained",
        owner_deleted_at="2026-10-26T00:00:00+00:00",
        open_requested=True,
        resource=resource(),
        operation_id="op",
    )
    row.update(overrides)
    return row


async def test_a_deleted_owner_workspace_is_destroyed_and_retired():
    row = deleted_row()
    claimed = {**row, "state": "cleanup_pending", "version": 4}
    lifecycle, repo, runtime = owner(
        [row], reclaim_claim=Mock(return_value={"acquired": True, "workbench": claimed})
    )
    await lifecycle.reap()
    runtime.destroy_workspace.assert_awaited_once_with(row["resource"])
    repo.transition.assert_called_once_with(claimed, "retired")
    repo.idle.assert_not_called()  # Never paused or preserved again.


async def test_an_occupied_deleted_owner_workspace_waits():
    row = deleted_row()
    lifecycle, repo, runtime = owner(
        [row], reclaim_claim=Mock(return_value={"acquired": False, "workbench": row})
    )
    await lifecycle.reap()
    runtime.destroy_workspace.assert_not_awaited()
    repo.transition.assert_not_called()


def resuming(lifecycle):
    row = dict(
        id="workspace",
        user_id="user",
        project_id="project",
        generation="generation",
        version=5,
        compute_epoch=2,
        operation_id="op",
        state="resuming",
        is_default=True,
        resource=resource(),
        binding={"provider": "sprites_v2", "artifact": IMAGE},
    )
    runtime = SimpleNamespace(
        resume=AsyncMock(side_effect=WorkerLost("gone")), recreate=AsyncMock()
    )
    host = SimpleNamespace(resource=dict(row["resource"]), artifact=IMAGE, runtime=runtime)
    lifecycle.progress = AsyncMock()
    return row, host, runtime


async def test_lost_compute_is_recreated_on_the_same_disk_under_a_persisted_intent():
    lifecycle, repo, _ = owner()
    row, host, runtime = resuming(lifecycle)

    async def recreate(target):
        target.resource.update(resource_id="machine-new", allocation_pending=False)

    runtime.recreate.side_effect = recreate
    persisted = []

    def transition(current, state, value=None):
        persisted.append((state, dict(value or {})))  # As serialized at call time.
        return {**current, "version": current["version"] + 1}

    repo.transition.side_effect = transition
    await lifecycle._start_host(row, SimpleNamespace(org_id="org"), host)
    (first, intent), (second, confirmed) = persisted
    assert first == "resuming" and intent["allocation_pending"] is True
    assert intent["volume_id"] == "disk-one"
    assert second == "resuming" and confirmed["resource_id"] == "machine-new"
    assert confirmed["volume_id"] == "disk-one"


async def test_a_lost_disk_retires_the_generation_for_a_fresh_open():
    lifecycle, repo, _ = owner()
    row, host, runtime = resuming(lifecycle)
    runtime.recreate.side_effect = WorkspaceDiskLost("gone")
    repo.transition.side_effect = lambda current, state, value=None: {
        **current,
        "version": current["version"] + 1,
    }
    with pytest.raises(WorkspaceUnavailable) as error:
        await lifecycle._start_host(row, SimpleNamespace(org_id="org"), host)
    assert error.value.code == "workbench_disk_lost" and error.value.retryable
    repo.disk_lost.assert_called_once()


def running_row(**overrides):
    row = dict(
        id="workspace",
        user_id="user",
        project_id="project",
        generation="generation",
        version=7,
        compute_epoch=2,
        operation_id="op",
        state="running",
        owner_deleted_at=None,
        open_requested=False,
        resource=resource(),
    )
    row.update(overrides)
    return row


async def test_maintenance_pauses_a_running_workspace_whose_compute_was_lost():
    # The Machine was deleted out of band: the health probe proves compute is gone.
    row = running_row()
    owned = {**row, "state": "pausing", "version": 8}
    lifecycle, repo, runtime = owner(
        [row],
        idle=Mock(return_value={"acquired": False, "workbench": row}),
        lifecycle_claim=Mock(return_value={"acquired": True, "workbench": owned}),
    )
    runtime.connect_task = AsyncMock(side_effect=WorkerLost("Machine was destroyed"))
    runtime.renew = AsyncMock()
    lifecycle.channel_factory = Mock(
        return_value=SimpleNamespace(runtime=runtime, resource=row["resource"])
    )
    lifecycle.service.connection = AsyncMock()
    lifecycle.billing.resume_session = AsyncMock()
    lifecycle.pause = AsyncMock()
    await lifecycle.reap()
    repo.lifecycle_claim.assert_called_once_with(row, suspend=True)
    lifecycle.pause.assert_awaited_once_with(owned)


async def test_opening_a_running_workspace_with_lost_compute_is_retryable():
    row = running_row()
    lifecycle, _, _ = owner(activity=Mock(return_value=row))
    lifecycle.service.context = Mock(return_value=({"workbench": row, "revision": "r"}, None))
    lifecycle.channels.is_healthy = Mock(return_value=False)
    lifecycle.ready = AsyncMock(side_effect=WorkerLost("Machine was destroyed"))
    with pytest.raises(WorkspaceUnavailable) as error:
        await lifecycle.request("user", "project")
    # Clients retry "preparing"; maintenance pauses it and the retry recreates compute.
    assert error.value.code == "workbench_preparing" and error.value.retryable


async def test_file_requests_on_lost_compute_are_retryable_not_server_errors():
    from contextlib import asynccontextmanager

    from src.platform.workspace.errors import WorkspaceError
    from src.platform.workspace.service import _borrowed

    @asynccontextmanager
    async def borrow(row):
        raise WorkerLost("Machine was destroyed")
        yield  # pragma: no cover

    with pytest.raises(WorkspaceError) as error:
        async with _borrowed(SimpleNamespace(borrow=borrow), running_row()):
            pass
    assert error.value.status_code == 503
    assert error.value.detail == {"code": "workbench_preparing", "retryable": True}
