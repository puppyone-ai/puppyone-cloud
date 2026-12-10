"""Cloud Computers billed by the time they are on, in rolling slices."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.exceptions import AppException, ErrorCode
from src.platform.billing.facts import summarize_computer_usage
from src.platform.billing.gateway import BillingGatewayError
from src.platform.billing.runtime import RuntimeMeteringService
from src.platform.workspace.lifecycle import failure, meter_context

from tests.platform.billing.runtime_support import _Gateway, _Repository
from tests.platform.workspace.unit.test_workspace_backup import _default_row, _make_lifecycle


@pytest.fixture
def rolling(monkeypatch):
    monkeypatch.setattr(settings, "RUNTIME_METERING_MODE", "required")
    monkeypatch.setattr(settings, "RUNTIME_COMPUTER_BILLING", "rolling")
    monkeypatch.setattr(settings, "RUNTIME_CHECKPOINT_SECONDS", 600)
    monkeypatch.setattr(settings, "RUNTIME_EXHAUSTED_GRACE_SECONDS", 600)


def _computer(**changes) -> dict:
    row = {
        "id": "wb-1",
        "generation": "g1",
        "compute_epoch": 3,
        "project_id": "project-1",
        "user_id": "user-1",
        "is_default": True,
        "binding": {"profile": "desktop", "platform": "linux"},
    }
    row.update(changes)
    return row


def test_computers_report_catalog_kind_and_machine_size(rolling):
    personal = meter_context(_computer(workbench_kind="personal_agent"), "org-1")
    assert personal["billing_kind"] == "computer.personal"
    assert personal["compute_profile"] == "linux-2c2g"
    assert personal["rolling"] is True
    project = meter_context(_computer(is_default=False, agent_registration_id="a-1"), "org-1")
    assert project["billing_kind"] == "computer.project"
    assert project["run_id"] == "cloud-workbench:wb-1:g1:3"


def test_legacy_billing_keeps_the_old_reservation(monkeypatch):
    monkeypatch.setattr(settings, "RUNTIME_COMPUTER_BILLING", "legacy")
    context = meter_context(_computer(), "org-1")
    assert "billing_kind" not in context
    assert context["source"] == "workspace"


def test_out_of_hours_start_has_its_own_failure_code():
    exc = AppException(
        code=ErrorCode.FORBIDDEN,
        status_code=402,
        message="no hours",
        details={"code": "runtime_credit_insufficient"},
    )
    assert failure(exc) == ("workbench_hours_exhausted", False)
    plan = AppException(
        code=ErrorCode.FORBIDDEN, status_code=402, message="plan", details={"code": "other"}
    )
    assert failure(plan) == ("workbench_plan_required", False)


async def _started(service, repository) -> str:
    context = {
        **meter_context(_computer(workbench_kind="personal_agent"), "org-1"),
    }
    run_id = await service.start_session(audit_context=context)
    await service.detach_session(run_id)
    return run_id


def _age(repository, run_id: str, seconds: int) -> None:
    repository.update(
        run_id, {"started_at": (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat()}
    )


@pytest.mark.asyncio
async def test_rolling_meter_reserves_a_slice_and_checkpoints_when_due(rolling):
    repository, gateway = _Repository(), _Gateway()
    service = RuntimeMeteringService(repository=repository, gateway=gateway)
    run_id = await _started(service, repository)
    reserve = next(call for call in gateway.calls if call[1].endswith("/runtime/reservations"))
    body = reserve[2]["body"]
    assert body["source"] == "computer.personal"
    assert body["compute_profile"] == "linux-2c2g"
    assert body["rolling"] is True
    assert "maximum_units" not in body
    assert repository.get(run_id).metadata["rolling"] is True

    # Not due yet: a plain heartbeat keeps the lease.
    await service.resume_session(run_id, project_id="project-1", actor_id="user-1")
    await service.detach_session(run_id)
    assert gateway.checkpoints == []

    _age(repository, run_id, 700)
    await service.resume_session(run_id, project_id="project-1", actor_id="user-1")
    await service.detach_session(run_id)
    assert len(gateway.checkpoints) == 1 and gateway.checkpoints[0] >= 700
    run = repository.get(run_id)
    assert run.actual_units == -(-gateway.checkpoints[0] // 60)
    assert run.metadata["billing_state"] == "ok"
    assert run.metadata["checkpoint_seconds"] == gateway.checkpoints[0]

    # The next checkpoint waits for another interval.
    await service.resume_session(run_id, project_id="project-1", actor_id="user-1")
    await service.detach_session(run_id)
    assert len(gateway.checkpoints) == 1


@pytest.mark.asyncio
async def test_exhausted_computer_gets_a_grace_before_it_should_sleep(rolling, monkeypatch):
    repository, gateway = _Repository(), _Gateway()
    service = RuntimeMeteringService(repository=repository, gateway=gateway)
    run_id = await _started(service, repository)
    _age(repository, run_id, 700)
    gateway.checkpoint_state = "exhausted"
    await service.resume_session(run_id, project_id="project-1", actor_id="user-1")
    await service.detach_session(run_id)
    assert repository.get(run_id).metadata["billing_state"] == "exhausted"
    assert await service.exhausted_past_grace(run_id) is False
    monkeypatch.setattr(settings, "RUNTIME_EXHAUSTED_GRACE_SECONDS", 0)
    assert await service.exhausted_past_grace(run_id) is True

    # Hours bought in the meantime clear it at the next checkpoint.
    gateway.checkpoint_state = "ok"
    _age(repository, run_id, 1400)
    await service.resume_session(run_id, project_id="project-1", actor_id="user-1")
    await service.detach_session(run_id)
    assert "exhausted_at" not in repository.get(run_id).metadata
    assert await service.exhausted_past_grace(run_id) is False


@pytest.mark.asyncio
async def test_settle_behind_a_racing_checkpoint_settles_at_the_checkpoint(rolling):
    repository, gateway = _Repository(), _Gateway()
    service = RuntimeMeteringService(repository=repository, gateway=gateway)
    run_id = await _started(service, repository)
    original = gateway.request
    attempts: list[dict] = []

    async def request(method, path, **kwargs):
        if path.endswith("/settle"):
            attempts.append(kwargs)
            if len(attempts) == 1:
                raise BillingGatewayError(
                    409,
                    {
                        "error": {
                            "code": "runtime_settlement_behind_checkpoint",
                            "details": {"checkpointed_seconds": 900},
                        }
                    },
                )
        return await original(method, path, **kwargs)

    gateway.request = request
    _age(repository, run_id, 300)
    assert await service.finish_session(run_id)
    assert repository.get(run_id).status == "settled"
    assert attempts[1]["body"]["runtime_seconds"] == 900
    assert attempts[1]["idempotency_key"].endswith(":checkpoint")


@pytest.mark.asyncio
async def test_reaper_puts_an_out_of_hours_computer_to_sleep(rolling):
    row = _default_row(state="running")
    lifecycle, service = _make_lifecycle()
    service.repository.due = Mock(return_value=[row])
    service.repository.lifecycle_claim = Mock(return_value={"acquired": True, "workbench": row})
    service.repository.get = Mock(return_value={**row, "state": "paused"})
    service.billing.exhausted_past_grace = AsyncMock(return_value=True)
    service.billing.seal_session = AsyncMock()
    await lifecycle._reap_provider("docker")
    service.repository.lifecycle_claim.assert_called_once_with(row, suspend=True)
    assert any(
        call.args[:2] == (row, "paused") for call in service.repository.transition.call_args_list
    )
    service.repository.progress.assert_any_call(
        {**row, "state": "paused"}, "paused", "workbench_hours_exhausted", False
    )
    service.billing.resume_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_reaper_leaves_a_covered_computer_running(rolling):
    row = _default_row(state="running")
    lifecycle, service = _make_lifecycle()
    service.repository.due = Mock(return_value=[row])
    service.repository.lifecycle_claim = Mock()
    service.billing.exhausted_past_grace = AsyncMock(return_value=False)
    await lifecycle._reap_provider("docker")
    service.repository.lifecycle_claim.assert_not_called()
    service.billing.resume_session.assert_awaited()


def test_usage_groups_meter_rows_by_computer():
    rows = [
        {
            "run_id": "cloud-workbench:wb-1:g:2",
            "runtime_kind": "computer.personal",
            "compute_profile": "linux-2c2g",
            "status": "running",
            "actual_units": 30,
            "metadata": {"billing_state": "low"},
        },
        {
            "run_id": "cloud-workbench:wb-1:g:1",
            "runtime_kind": "computer.personal",
            "compute_profile": "linux-2c2g",
            "status": "settled",
            "actual_units": 45,
            "metadata": {},
        },
        {
            "run_id": "cloud-workbench:wb-2:g:1",
            "runtime_kind": "computer.project",
            "compute_profile": "linux-2c2g",
            "status": "settled",
            "actual_units": 5,
            "metadata": {},
        },
    ]
    usage = summarize_computer_usage(rows)
    assert usage[0] == {
        "computer_id": "wb-1",
        "kind": "computer.personal",
        "profile": "linux-2c2g",
        "units": 75,
        "running": True,
        "state": "low",
    }
    assert usage[1]["computer_id"] == "wb-2" and usage[1]["running"] is False
