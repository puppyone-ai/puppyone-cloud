"""An interrupted opening reaches the caller with a code, never as a bare 500.

Opening a workspace crosses the database, the provider and a connection to the
machine. Before this contract, a dropped connection, a 35-second readiness
timeout or a moved authorization revision during GET/POST /workbench escaped as
"Internal Server Error", so Desktop could only say "Cloud Computer couldn't be
opened" and nobody could count which interruption it was.
"""

import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from loguru import logger as loguru_logger
from postgrest.exceptions import APIError
from starlette.exceptions import HTTPException as StarletteHTTPException

from src.exception_handler import http_exception_handler
from src.platform.access.adapters.api.workbench_router import (
    get_workbench_service,
    public_workbench,
    router,
    workspace_error_handler,
)
from src.platform.auth.dependencies import get_current_user
from src.platform.sandbox import WorkerDisconnected, WorkerLost, WorkspaceDiskLost
from src.platform.workspace.errors import WorkspaceError, opening_failure
from src.platform.workspace.execution.runtime_contract import WorkspaceUnavailable
from src.platform.workspace.lifecycle import WorkbenchLifecycle
from src.platform.workspace.screen import WorkspaceScreen
from src.utils.logging_setup import InterceptHandler


def sql_refusal(code, message):
    return APIError({"code": code, "message": message, "details": None, "hint": None})


# (raised inside the opening, HTTP status, code, retryable)
INTERRUPTIONS = [
    (
        WorkerDisconnected("Workspace changed during opening"),
        503,
        "workbench_connection_unavailable",
        True,
    ),
    (ConnectionResetError("peer reset"), 503, "workbench_connection_unavailable", True),
    (TimeoutError(), 503, "workbench_connection_timeout", True),
    (WorkerLost("compute is gone"), 503, "workbench_preparing", True),
    (WorkspaceDiskLost("disk is gone"), 503, "workbench_disk_lost", True),
    (WorkspaceUnavailable("workbench_hours_exhausted"), 402, "workbench_hours_exhausted", False),
    (WorkspaceUnavailable("workbench_plan_required"), 402, "workbench_plan_required", False),
    (
        WorkspaceUnavailable("workbench_requires_recovery"),
        409,
        "workbench_requires_recovery",
        False,
    ),
    (
        WorkspaceUnavailable("workbench_protocol_mismatch"),
        503,
        "workbench_protocol_mismatch",
        False,
    ),
    (
        WorkspaceUnavailable("workbench_connection_unavailable", retryable=True),
        503,
        "workbench_connection_unavailable",
        True,
    ),
    (PermissionError("revoked"), 403, "workbench_access_denied", False),
    (sql_refusal("P0001", "agent_context_changed"), 409, "workbench_context_changed", True),
    (sql_refusal("55000", "workbench_fenced"), 409, "workbench_operation_replaced", True),
    (sql_refusal("55000", "workbench_not_running"), 409, "workbench_not_running", True),
    (sql_refusal("42501", "workbench_unavailable"), 409, "workbench_unavailable", False),
]


def application(status=None, request_open=None):
    app = FastAPI()
    app.include_router(router)
    app.add_exception_handler(WorkspaceError, workspace_error_handler)
    app.add_exception_handler(StarletteHTTPException, http_exception_handler)
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(user_id="user")
    service = SimpleNamespace(
        opening=SimpleNamespace(status_with_grant=status or AsyncMock()),
        request_open=request_open or AsyncMock(),
    )
    app.dependency_overrides[get_workbench_service] = lambda: service
    return TestClient(app, raise_server_exceptions=False)


def call(stage, error):
    if stage == "status":
        client = application(status=AsyncMock(side_effect=error))
        return client.get("/api/v1/projects/project/workbench?wait_seconds=20")
    client = application(request_open=AsyncMock(side_effect=error))
    return client.post("/api/v1/projects/project/workbench")


@pytest.mark.parametrize("stage", ["status", "open"])
@pytest.mark.parametrize(("error", "status", "code", "retryable"), INTERRUPTIONS)
def test_an_interrupted_opening_returns_its_code(stage, error, status, code, retryable):
    response = call(stage, error)
    assert response.status_code == status
    assert response.json()["data"] == {"code": code, "retryable": retryable}


@pytest.mark.parametrize("stage", ["status", "open"])
def test_a_structured_refusal_keeps_its_contract(stage):
    response = call(stage, WorkspaceError(409, {"code": "workbench_generation_changed"}))
    assert response.status_code == 409
    assert response.json()["data"] == {"code": "workbench_generation_changed"}


@pytest.mark.parametrize("stage", ["status", "open"])
def test_billing_and_auth_refusals_keep_their_own_status(stage):
    response = call(stage, HTTPException(402, {"code": "entitlement_required"}))
    assert response.status_code == 402
    assert response.json()["data"] == {"code": "entitlement_required"}


@pytest.mark.parametrize("stage", ["status", "open"])
def test_an_unclassified_failure_is_still_a_server_error(stage):
    # Hiding a real bug as a retryable refusal would make it look transient.
    assert call(stage, RuntimeError("invariant broken")).status_code == 500


def test_every_failure_is_logged_with_its_code_stage_and_request(caplog):
    caplog.set_level(logging.WARNING, logger="src.platform.access.adapters.api.workbench_router")
    call("status", TimeoutError())
    call("open", RuntimeError("invariant broken"))
    records = [
        r.workbench_open for r in caplog.records if r.getMessage() == "workbench_open_failed"
    ]
    assert [(r["stage"], r["code"], r["status"]) for r in records] == [
        ("status", "workbench_connection_timeout", 503),
        ("open", "unclassified", 500),
    ]
    assert all({"project_id", "retryable", "error_type", "request_id"} <= set(r) for r in records)


def test_a_successful_opening_keeps_its_response():
    row = {
        "id": "w",
        "generation": "g",
        "project_id": "project",
        "state": "running",
        "target_ref": "r",
    }
    client = application(
        status=AsyncMock(return_value=(row, {"entries": []}, None)),
        request_open=AsyncMock(return_value=row),
    )
    status = client.get("/api/v1/projects/project/workbench")
    assert status.status_code == 200 and status.json()["entries"] == []
    assert client.post("/api/v1/projects/project/workbench").status_code == 200


def test_already_described_errors_are_not_reclassified():
    assert opening_failure(WorkspaceError(404, {"code": "workbench_not_found"})) is None
    assert opening_failure(HTTPException(402, "plan")) is None
    assert opening_failure(RuntimeError("unknown")) is None


def lifecycle_with(request_open):
    row = dict(
        id="workspace",
        user_id="user",
        project_id="project",
        generation="g",
        compute_epoch=1,
        operation_id="operation",
        open_requested=False,
        state="paused",
        open_deadline=(datetime.now(UTC) + timedelta(minutes=1)).isoformat(),
        binding={"provider": "third", "artifact": "pinned"},
        resource=None,
    )
    provider = SimpleNamespace(
        name="third",
        capabilities=SimpleNamespace(shared_workspace=True, native_files=True),
        validate=Mock(),
        preflight=AsyncMock(),
        aclose=AsyncMock(),
    )
    service = SimpleNamespace(
        repository=Mock(request_open=request_open),
        authorization=Mock(),
        context=Mock(return_value=({"revision": {"v": 1}, "workbench": row}, object())),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        channel_factory=Mock(),
        providers=lambda _: provider,
        channels=Mock(),
        check=AsyncMock(),
    )
    return WorkbenchLifecycle(service), service, row


@pytest.mark.parametrize("state", ["allocating", "resuming", "retained", "cleanup_pending"])
@pytest.mark.parametrize("code", ["workbench_hours_exhausted", "workbench_plan_required"])
@pytest.mark.asyncio
async def test_failed_meter_is_not_masked_by_reconciliation(state, code):
    owner, service, row = lifecycle_with(Mock())
    row.update(state=state, operation_error=code, operation_phase="failed")
    owner.preflight = AsyncMock()
    with pytest.raises(WorkspaceUnavailable) as refused:
        await owner.request("user", "project")
    assert refused.value.code == code
    assert not refused.value.retryable
    owner.preflight.assert_not_awaited()
    service.repository.request_open.assert_not_called()
    with pytest.raises(WorkspaceError) as screen:
        WorkspaceScreen._require_stream(row)
    assert screen.value.status_code == 402
    assert screen.value.detail == {"code": code, "retryable": False}


@pytest.mark.asyncio
async def test_billing_refusal_during_preflight_beats_generic_recovery():
    refused = {"state": "retained", "operation_error": "workbench_hours_exhausted"}
    owner, _, _ = lifecycle_with(Mock(return_value=refused))
    with pytest.raises(WorkspaceUnavailable, match="workbench_hours_exhausted"):
        await owner.request("user", "project")


@pytest.mark.asyncio
async def test_recovery_without_billing_error_stays_blocked():
    owner, service, row = lifecycle_with(Mock())
    row.update(state="retained", operation_error="workbench_connection_timeout")
    with pytest.raises(WorkspaceUnavailable, match="workbench_requires_recovery"):
        await owner.request("user", "project")
    service.repository.request_open.assert_not_called()


@pytest.mark.parametrize("state", ["retired", "paused"])
@pytest.mark.asyncio
async def test_previous_denial_does_not_prevent_a_new_explicit_start(state):
    request = Mock(return_value={"state": state, "open_requested": True})
    owner, _, row = lifecycle_with(request)
    owner.preflight = AsyncMock(return_value=row["binding"])
    row.update(state=state, operation_error="workbench_hours_exhausted")
    assert (await owner.request("user", "project"))["open_requested"]
    request.assert_called_once()


@pytest.mark.asyncio
async def test_unallocated_denial_retires_in_one_claim_using_the_returned_version():
    owner, service, row = lifecycle_with(Mock())
    row.update(state="allocating", operation_error="workbench_hours_exhausted", version=3)
    retained = {**row, "state": "retained", "version": 4}
    service.repository.transition.side_effect = [retained, {**retained, "state": "retired"}]
    service.channel_factory.return_value.runtime.aclose = AsyncMock()
    owner._seal_cancel_billing = AsyncMock()
    owner._try_cancel_billing = AsyncMock()
    owner._revoke_tunnel = AsyncMock()
    await owner._preserve_failed_start(row)
    assert [call.args for call in service.repository.transition.call_args_list] == [
        (row, "retained"),
        (retained, "retired"),
    ]
    service.channel_factory.return_value.runtime.resolve.assert_not_called()
    owner._seal_cancel_billing.assert_awaited_once()
    owner._try_cancel_billing.assert_awaited_once()


@pytest.mark.parametrize("resource", [{"allocation_pending": True}, {"volume_id": "original"}])
@pytest.mark.asyncio
async def test_a_refusal_cannot_discard_an_unconfirmed_allocation_or_disk(resource):
    owner, service, row = lifecycle_with(Mock())
    row.update(state="allocating", operation_error="workbench_hours_exhausted", resource=resource)
    runtime = service.channel_factory.return_value.runtime
    runtime.aclose = AsyncMock()
    runtime.resolve = AsyncMock(return_value=[])
    with pytest.raises(WorkerDisconnected):
        await owner._preserve_failed_start(row)
    service.repository.transition.assert_not_called()


@pytest.mark.asyncio
async def test_a_revision_change_during_preflight_is_decided_again_on_fresh_facts():
    request_open = Mock(
        side_effect=[
            sql_refusal("P0001", "agent_context_changed"),
            {"state": "paused", "open_requested": True},
        ]
    )
    owner, service, _ = lifecycle_with(request_open)
    assert (await owner.request("user", "project"))["open_requested"]
    assert service.context.call_count == 2
    assert request_open.call_count == 2


@pytest.mark.asyncio
async def test_a_second_revision_change_is_reported_not_retried_forever():
    request_open = Mock(side_effect=sql_refusal("P0001", "agent_context_changed"))
    owner, _, _ = lifecycle_with(request_open)
    with pytest.raises(APIError):
        await owner.request("user", "project")
    assert request_open.call_count == 2


@pytest.mark.asyncio
async def test_other_refusals_are_not_retried():
    request_open = Mock(side_effect=sql_refusal("42501", "workbench_unavailable"))
    owner, _, _ = lifecycle_with(request_open)
    with pytest.raises(APIError):
        await owner.request("user", "project")
    assert request_open.call_count == 1


def handoff_service():
    """A workspace whose durable opening waits in checking_files for its consumer."""
    from contextlib import asynccontextmanager

    from src.platform.workspace.service import WorkbenchService

    row = dict(
        id="workspace",
        user_id="owner",
        project_id="project",
        generation="one",
        compute_epoch=1,
        state="resuming",
        binding={"provider": "sprites_v2"},
        resource={"id": "machine"},
        open_requested=True,
        operation_phase="checking_files",
        owner_deleted_at=None,
        open_deadline=(datetime.now(UTC) + timedelta(minutes=2)).isoformat(),
        operation_until=(datetime.now(UTC) + timedelta(minutes=2)).isoformat(),
    )
    context = {"workbench": row, "facts": {}, "revision": {"project": "project", "version": 1}}
    host = SimpleNamespace(admitted_row=row)

    @asynccontextmanager
    async def borrow(_):
        yield host

    service = WorkbenchService(
        Mock(),
        Mock(operation=AsyncMock(return_value={"entries": []})),
        Mock(check_session=AsyncMock()),
        repository=Mock(),
        authorization=Mock(),
    )
    service.context = Mock(return_value=(context, object()))
    service.channels = Mock(borrow=Mock(side_effect=borrow))
    service.repository.finish_open.return_value = {
        **row,
        "state": "running",
        "open_requested": False,
    }
    return service


@pytest.mark.asyncio
async def test_a_failed_handoff_leaves_the_opening_for_the_next_request_to_finish():
    # Marking the durable operation failed would send the start through
    # failed-start preservation (retained); a non-terminal error would make the
    # next poll fail at once. The operation stays as it was instead.
    service = handoff_service()
    service.filesystem.operation = AsyncMock(
        side_effect=[WorkerDisconnected("machine connection dropped"), {"entries": []}]
    )
    with pytest.raises(WorkerDisconnected):
        await service.opening.status("owner", "project")
    service.repository.progress.assert_not_called()
    service.repository.finish_open.assert_not_called()

    row, root = await service.opening.status("owner", "project")
    assert row["state"] == "running" and root == {"entries": []}
    service.repository.finish_open.assert_called_once()
    service.repository.progress.assert_not_called()


def test_workbench_open_report_survives_loguru_intercept_bridge():
    captured = []
    sink_id = loguru_logger.add(lambda message: captured.append(message.record))
    router_logger = logging.getLogger("src.platform.access.adapters.api.workbench_router")
    saved = (router_logger.handlers[:], router_logger.level, router_logger.propagate)
    try:
        router_logger.handlers = [InterceptHandler()]
        router_logger.setLevel(logging.WARNING)
        router_logger.propagate = False
        response = call("open", WorkspaceUnavailable("workbench_connection_unavailable", retryable=True))
    finally:
        router_logger.handlers, router_logger.propagate = saved[0], saved[2]
        router_logger.setLevel(saved[1])
        loguru_logger.remove(sink_id)

    assert response.status_code == 503
    records = [r for r in captured if r["message"] == "workbench_open_failed"]
    assert len(records) == 1
    report = records[0]["extra"].get("workbench_open")
    assert report is not None
    assert report["stage"] == "open"
    assert report["project_id"] == "project"
    assert report["code"] == "workbench_connection_unavailable"
    assert report["status"] == 503
    assert report["retryable"] is True
    assert report["error_type"] == "WorkspaceUnavailable"
    assert "request_id" in report


@pytest.mark.asyncio
async def test_background_start_failure_logs_allowlisted_workbench_open_report():
    owner, service, row = lifecycle_with(Mock())
    row["open_requested"] = True
    row["operation_id"] = "op-start-failure-1"
    service.repository.begin_open.return_value = {
        "acquired": True,
        "workbench": row,
        "facts": {},
    }
    service.repository.get.return_value = row
    service.billing.detach_session = AsyncMock()
    service.authorization.authorize_facts.side_effect = WorkspaceUnavailable(
        "workbench_connection_unavailable", retryable=True
    )

    captured = []
    sink_id = loguru_logger.add(lambda message: captured.append(message.record))
    lifecycle_logger = logging.getLogger("src.platform.workspace.lifecycle")
    saved = (lifecycle_logger.handlers[:], lifecycle_logger.level, lifecycle_logger.propagate)
    try:
        lifecycle_logger.handlers = [InterceptHandler()]
        lifecycle_logger.setLevel(logging.ERROR)
        lifecycle_logger.propagate = False
        await owner.execute(row)
    finally:
        lifecycle_logger.handlers, lifecycle_logger.propagate = saved[0], saved[2]
        lifecycle_logger.setLevel(saved[1])
        loguru_logger.remove(sink_id)

    records = [r for r in captured if r["message"] == "workbench_start_failed"]
    assert len(records) == 1
    assert records[0]["extra"].get("workbench_open") == {
        "stage": "start",
        "project_id": "project",
        "workbench_id": "workspace",
        "operation_id": "op-start-failure-1",
        "code": "workbench_connection_unavailable",
        "retryable": True,
        "error_type": "WorkspaceUnavailable",
    }
    assert records[0]["exception"] is not None


def test_public_workbench_exposes_operation_id_for_status_polling_correlation():
    row = {
        "id": "wb-1",
        "generation": "gen-1",
        "project_id": "proj-1",
        "state": "paused",
        "target_ref": "refs/heads/main",
        "operation_id": "op-poll-123",
        "open_requested": False,
        "operation_phase": "failed",
        "operation_error": "workbench_connection_unavailable",
        "operation_retryable": True,
    }
    result = public_workbench(row)
    assert result["operation"] == {
        "id": "op-poll-123",
        "pending": False,
        "phase": "failed",
        "deadline": None,
        "error": "workbench_connection_unavailable",
        "retryable": True,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", [
    {"operation_id": "new-lease"},
    {"operation_until": "2020-01-01T00:00:00+00:00"},
    {"operation_until": "invalid"},
    {"open_requested": False},
    {"sandbox_deployment": "different"},
])
async def test_root_read_cannot_commit_a_replaced_opening(replacement):
    service = handoff_service()
    original = service.context.return_value[0]
    original["workbench"]["operation_id"] = "original"
    newer = {**original, "workbench": {**original["workbench"], **replacement}}
    service.context.return_value = (newer, object())
    with pytest.raises(WorkerDisconnected, match="changed during opening"):
        await service.opening.prepare("owner", "project", "one", context=original)
    service.repository.finish_open.assert_not_called()
