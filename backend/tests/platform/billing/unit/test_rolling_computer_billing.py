"""Cloud Computers billed by the time they are on, in rolling slices."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.exceptions import AppException, ErrorCode
from src.platform.billing.facts import merge_computer_usage, summarize_computer_usage
from src.platform.billing.gateway import BillingGatewayError
from src.platform.billing.runtime import RuntimeMeteringService, RuntimeReservationInactive
from src.platform.sandbox import WorkspaceUnavailable
from src.platform.workspace.lifecycle import WorkbenchLifecycle, failure, meter_context
from tests.platform.billing.runtime_support import _Gateway, _Repository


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
async def test_a_settled_session_rejects_admission_without_a_second_charge(rolling):
    repository, gateway = _Repository(), _Gateway()
    service = RuntimeMeteringService(repository=repository, gateway=gateway)
    run_id = await _started(service, repository)
    assert await service.finish_session(run_id)
    calls = list(gateway.calls)
    with pytest.raises(RuntimeReservationInactive) as conflict:
        await service.check_session(run_id)
    assert conflict.value.run.status == "settled"
    assert conflict.value.run.metadata["actor_id"] == "user-1"
    assert await service.finish_session(run_id)
    assert gateway.calls == calls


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


@pytest.mark.asyncio
async def test_preflight_checks_live_catalog_with_no_reservation(rolling, monkeypatch):
    import httpx

    from src.platform.billing.gateway import PuppyPayGateway
    from src.platform.workspace.computer_preflight import check_computer_meters

    response = {"kinds": ["computer.personal"], "profiles": ["standard"]}

    def handle(request):
        assert request.method == "GET"
        assert request.url.path == "/internal/v1/billing/runtime/computer-meters"
        assert request.headers["X-Internal-Secret"] == "internal-test"
        return httpx.Response(200, json=response)

    gateway = PuppyPayGateway(
        base_url="https://example.invalid",
        internal_secret="internal-test",
        transport=httpx.MockTransport(handle),
    )
    with pytest.raises(ValueError) as error:
        await check_computer_meters(gateway)
    assert "computer.project" in str(error.value)
    assert "linux-2c2g" in str(error.value)
    response["kinds"].append("computer.project")
    response["profiles"].append("linux-2c2g")
    await check_computer_meters(gateway)
    # A deployment that starts Windows computers has to be able to meter them too.
    from src.config import settings

    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "aliyun_ecs")
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_IMAGE", "m-j6c0000000000000")
    with pytest.raises(ValueError, match="windows-2c2g"):
        await check_computer_meters(gateway)


@pytest.mark.asyncio
async def test_reopening_after_insufficient_hours_rechecks_the_same_epoch(rolling):
    context = meter_context(_computer(), "org-1")
    repo = _Repository()
    gateway = _Gateway(BillingGatewayError(402, {"error": {"code": "runtime_credit_insufficient"}}))
    meter = RuntimeMeteringService(repository=repo, gateway=gateway)
    for _ in range(2):
        with pytest.raises(AppException) as error:
            await meter.ensure_session(audit_context=context)
        assert failure(error.value) == ("workbench_hours_exhausted", False)
        assert repo.get(context["run_id"]).status == "denied"

    gateway.reserve_error = None
    run_id = await meter.ensure_session(audit_context=context)
    await meter.detach_session(run_id)
    assert run_id == context["run_id"]
    assert repo.get(run_id).status == "running"
    assert len(gateway.calls) == 3
    assert len({call[2]["idempotency_key"] for call in gateway.calls}) == 1


@pytest.mark.parametrize(
    "changed",
    [
        {"last_error": "runtime_access_revoked"},
        {"reservation_id": "already-reserved"},
        {"status": "settled"},
        {"compute_profile": "another-size"},
        {"metadata": {"actor_id": "other", "rolling": True}},
    ],
)
@pytest.mark.asyncio
async def test_reopen_does_not_reuse_other_denials_or_bound_reservations(rolling, changed):
    context = meter_context(_computer(), "org-1")
    repo = _Repository()
    gateway = _Gateway(BillingGatewayError(402, {"error": {"code": "runtime_credit_insufficient"}}))
    meter = RuntimeMeteringService(repository=repo, gateway=gateway)
    with pytest.raises(AppException):
        await meter.ensure_session(audit_context=context)
    repo.update(context["run_id"], changed)
    with pytest.raises(AppException) as error:
        await meter.ensure_session(audit_context=context)
    assert failure(error.value) == ("workbench_billing_conflict", False)
    assert len(gateway.calls) == 1


@pytest.mark.parametrize(
    "status, reason, expected, retryable",
    [
        (403, "forbidden", "workbench_access_denied", False),
        (404, "missing", "workbench_unavailable", False),
        (409, "runtime_run_in_progress", "workbench_billing_pending", True),
        (409, "runtime_run_identity_conflict", "workbench_billing_conflict", False),
        (409, "another_open", "workbench_start_conflict", True),
        (429, "rate_limited", "workbench_busy", True),
        (503, "billing_upstream_unavailable", "workbench_billing_unavailable", True),
        (503, "upstream_failure", "workbench_start_failed", True),
        (504, "timeout", "workbench_start_timeout", True),
        (400, "bad_request", "workbench_start_failed", False),
    ],
)
def test_start_failure_reasons(status, reason, expected, retryable):
    exc = AppException(
        code=ErrorCode.BAD_REQUEST, status_code=status, message="private", details={"code": reason}
    )
    assert failure(exc) == (expected, retryable)


@pytest.mark.asyncio
async def test_another_opener_already_rechecking_hours_does_not_reserve_twice(rolling, monkeypatch):
    context = meter_context(_computer(), "org-1")
    repo = _Repository()
    gateway = _Gateway(BillingGatewayError(402, {"error": {"code": "runtime_credit_insufficient"}}))
    meter = RuntimeMeteringService(repository=repo, gateway=gateway)
    with pytest.raises(AppException):
        await meter.ensure_session(audit_context=context)

    def lost_claim(**kw):
        repo.update(kw["run_id"], {"status": "pending_reservation", "last_error": None})
        return None

    monkeypatch.setattr(repo, "claim_reservation_retry", lost_claim)
    with pytest.raises(AppException) as error:
        await meter.ensure_session(audit_context=context)
    assert failure(error.value) == ("workbench_billing_pending", True)
    assert len(gateway.calls) == 1


@pytest.mark.parametrize(
    "error, expected",
    [
        (BillingGatewayError(403, {}), ("workbench_billing_unavailable", False)),
        (BillingGatewayError(503, {}), ("workbench_billing_unavailable", True)),
        (ValueError("expired"), ("workbench_billing_conflict", False)),
    ],
)
@pytest.mark.asyncio
async def test_internal_meter_refusals_are_not_project_denials(rolling, error, expected):
    service = Mock()
    service.billing.ensure_session = AsyncMock(side_effect=error)
    lifecycle = WorkbenchLifecycle(service)
    with pytest.raises(WorkspaceUnavailable) as caught:
        await lifecycle._start_host(_computer(), Mock(org_id="org-1"), Mock())
    assert failure(caught.value) == expected
    service.billing.check_session.assert_not_called()


@pytest.mark.parametrize("reverse", [False, True])
def test_replaced_and_parallel_instances_share_one_computer_and_keep_all_settlements(reverse):
    rows = [
        {
            "project_id": "pc-1",
            "run_id": f"cloud-workbench:{instance}:g:0",
            "runtime_kind": "computer.project",
            "compute_profile": "standard",
            "status": "running",
            "actual_units": 999,
            "metadata": {"billing_state": state},
        }
        for instance, state in [("old", "low"), ("replacement", "ok")]
    ]
    live = summarize_computer_usage(rows[::-1] if reverse else rows)
    assert len(live) == 1
    assert live[0]["computer_id"] == "pc-1"
    assert live[0]["units"] == 1998
    charges = [
        {"computer_id": "pc-1", "kind": "computer.personal", "profile": "large", "units": 7},
        {"computer_id": "pc-1", "kind": "computer.project", "profile": "standard", "units": 16},
    ]
    assert merge_computer_usage(charges, live) == [{**live[0], "units": 23}]
    assert live[0]["state"] == "low"
    assert merge_computer_usage(charges, [])[0]["units"] == 23
