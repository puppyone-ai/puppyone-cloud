from __future__ import annotations

from types import SimpleNamespace

import pytest

import src.platform.billing.router as billing_router
from src.config import settings
from src.exceptions import AppException, ForbiddenException
from src.platform.billing.gateway import BillingGatewayError
from src.platform.billing.models import (
    AddOnChangeRequest,
    CancellationRequest,
    CheckoutRequest,
    PlanQuoteRequest,
    QuoteApplyRequest,
    RuntimeOverageRequest,
    SeatQuoteRequest,
    TopUpRequest,
)
from src.platform.billing.operations import BillingOperation
from src.platform.billing.router import (
    _seat_operation,
    _translate,
    _usage_percent,
    catalog,
    checkout,
    plan_change,
    plan_quote,
    seat_quote,
    summary,
)
from tests.platform.billing.support import _Gateway, _Operations, _Organizations


class _CheckoutGateway(_Gateway):
    async def request(self, method: str, path: str, **kwargs):
        self.calls.append((method, path, kwargs))
        if self.timeline is not None:
            self.timeline.append(f"gateway:{path.rsplit('/', 1)[-1]}")
        if path.endswith("/summary"):
            return {
                "plan_id": "free",
                "seat_quantity": 1,
                "source_revision": 7,
            }
        return {
            "checkout_id": "checkout-1",
            "checkout_url": "https://checkout.example/session",
            "quote": {
                "quote_id": "quote-1",
                "org_id": "org-1",
                "current_plan_id": "free",
                "target_plan_id": "plus",
                "current_seats": 1,
                "target_seats": 2,
                "application_mode": "checkout",
            },
        }


class _PlanChangeGateway(_Gateway):
    async def request(self, method: str, path: str, **kwargs):
        self.calls.append((method, path, kwargs))
        if path.endswith("/summary"):
            return {
                "plan_id": "free",
                "seat_quantity": 1,
                "source_revision": 99,
            }
        return {
            "quote_id": "quote-1",
            "org_id": "org-1",
            "current_plan_id": "free",
            "target_plan_id": "plus",
            "current_seats": 1,
            "target_seats": 2,
            "application_mode": "plan_change",
        }


@pytest.fixture
def enabled(monkeypatch):
    monkeypatch.setattr(settings, "BILLING_UI_ENABLED", True)
    monkeypatch.setattr(settings, "BILLING_WRITES_ENABLED", True)


@pytest.mark.asyncio
@pytest.mark.parametrize("allowlist", ["", "org-10"])
@pytest.mark.parametrize(
    "name,payload,extra",
    [
        ("plan_quote", PlanQuoteRequest(target_plan_id="plus", seat_quantity=1), {}),
        ("seat_quote", SeatQuoteRequest(seat_quantity=1), {}),
        ("checkout", CheckoutRequest(plan_id="plus", quote_id="old-quote"), {}),
        ("plan_change", QuoteApplyRequest(quote_id="old-quote"), {}),
        ("seats_change", QuoteApplyRequest(quote_id="old-quote"), {}),
        ("cancel", CancellationRequest(cancel_at_period_end=False), {}),
        ("portal", None, {}),
        ("runtime_top_up", TopUpRequest(pack_id="ru_1000"), {}),
        ("runtime_overage", RuntimeOverageRequest(enabled=True, monthly_limit_cents=100), {}),
        ("add_on", AddOnChangeRequest(quantity=1), {"add_on_id": "extra-hours"}),
    ],
)
async def test_all_purchase_routes_reject_outside_rollout_before_upstream(
    enabled,
    monkeypatch,
    allowlist,
    name,
    payload,
    extra,
):
    monkeypatch.setattr(settings, "BILLING_PURCHASE_ORG_IDS", allowlist)
    gateway = _Gateway()
    extra = dict(extra)
    args = ("org-1",) if payload is None else ("org-1", payload)
    if name == "add_on":
        args = ("org-1", extra.pop("add_on_id"), payload)
    with pytest.raises(AppException) as error:
        await getattr(billing_router, name)(
            *args,
            **extra,
            authorization="Bearer desktop-token",
            idempotency_key="purchase",
            current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
            org_service=_Organizations("owner"),
            gateway=gateway,
        )
    assert error.value.status_code == 503
    assert error.value.details["code"] == "billing_rollout_not_enabled"
    assert gateway.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["owner", "member"])
@pytest.mark.parametrize(
    "name,payload,extra",
    [
        ("cancel", CancellationRequest(cancel_at_period_end=True), {}),
        ("add_on", AddOnChangeRequest(quantity=0), {"add_on_id": "extra-hours"}),
        ("runtime_overage", RuntimeOverageRequest(enabled=False, monthly_limit_cents=0), {}),
    ],
)
async def test_stopping_charges_preserves_owner_checks_when_purchases_are_closed(
    enabled,
    monkeypatch,
    role,
    name,
    payload,
    extra,
):
    monkeypatch.setattr(settings, "BILLING_PURCHASE_ORG_IDS", "")
    monkeypatch.setattr(settings, "BILLING_WRITES_ENABLED", False)
    gateway = _Gateway()
    extra = dict(extra)
    args = ("org-1", payload)
    if name == "add_on":
        args = ("org-1", extra.pop("add_on_id"), payload)

    async def call():
        return await getattr(billing_router, name)(
            *args,
            **extra,
            authorization="Bearer desktop-token",
            idempotency_key="stop",
            current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
            org_service=_Organizations(role),
            gateway=gateway,
        )

    if role == "owner":
        assert await call() == {"ok": True}
        assert len(gateway.calls) == 1
    else:
        with pytest.raises(ForbiddenException):
            await call()
        assert gateway.calls == []


@pytest.mark.asyncio
async def test_rollout_allows_selected_owner_quote_and_preserves_reads(enabled, monkeypatch):
    monkeypatch.setattr(settings, "BILLING_PURCHASE_ORG_IDS", "org-1")
    gateway = _Gateway()
    kwargs = dict(
        authorization="Bearer desktop-token",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner"),
        gateway=gateway,
    )
    await plan_quote(
        "org-1",
        PlanQuoteRequest(target_plan_id="plus", seat_quantity=1),
        idempotency_key="quote",
        **kwargs,
    )
    monkeypatch.setattr(settings, "BILLING_PURCHASE_ORG_IDS", "")
    await summary("org-1", **kwargs)
    await catalog(gateway=gateway)
    assert [row[0] for row in gateway.calls] == ["POST", "GET", "GET"]


@pytest.mark.asyncio
async def test_catalog_is_fail_closed_when_ui_flag_is_disabled(monkeypatch) -> None:
    monkeypatch.setattr(settings, "BILLING_UI_ENABLED", False)
    gateway = _Gateway()
    with pytest.raises(AppException) as caught:
        await catalog(gateway=gateway)
    assert caught.value.status_code == 404
    assert gateway.calls == []


@pytest.mark.asyncio
async def test_billing_reads_require_owner_before_calling_puppypay(enabled) -> None:
    gateway = _Gateway()
    with pytest.raises(ForbiddenException):
        await summary(
            "org-1",
            authorization="Bearer desktop-token",
            current_user=SimpleNamespace(user_id="user-1", email="member@example.com"),
            org_service=_Organizations("member"),
            gateway=gateway,
        )
    assert gateway.calls == []


@pytest.mark.asyncio
async def test_checkout_requires_idempotency_and_uses_service_principal(
    enabled,
    monkeypatch,
) -> None:
    timeline: list[str] = []
    gateway = _CheckoutGateway(timeline=timeline)
    operations = _Operations(timeline)
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)
    with pytest.raises(AppException) as missing:
        await checkout(
            "org-1",
            CheckoutRequest(plan_id="plus", seat_quantity=2, quote_id="quote-1"),
            authorization="Bearer desktop-token",
            idempotency_key=None,
            current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
            org_service=_Organizations("owner"),
            gateway=gateway,
        )
    assert missing.value.status_code == 400
    assert gateway.calls == []

    result = await checkout(
        "org-1",
        CheckoutRequest(plan_id="plus", seat_quantity=2, quote_id="quote-1"),
        authorization="Bearer desktop-token",
        idempotency_key="desktop:checkout:1",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner"),
        gateway=gateway,
    )
    _, _, kwargs = gateway.calls[-1]
    assert "authorization" not in kwargs
    assert kwargs["actor_user_id"] == "user-1"
    assert kwargs["actor_email"] == "owner@example.com"
    assert kwargs["idempotency_key"] == "desktop:checkout:1"
    assert result["operation"] == {
        "id": "operation-1",
        "org_id": "org-1",
        "kind": "checkout",
        "state": "processing",
        "terminal": False,
        "retryable": True,
        "action_required": False,
        "target_plan_id": "plus",
        "current_seat_quantity": 1,
        "target_seat_quantity": 2,
        "quote_id": "quote-1",
        "confirmed_revision": None,
        "error_code": None,
        "created_at": None,
        "updated_at": None,
        "completed_at": None,
    }
    assert operations.values == {
        "org_id": "org-1",
        "kind": "checkout",
        "idempotency_key": "desktop:checkout:1",
        "actor_user_id": "user-1",
        "quote_id": "quote-1",
        "application_mode": "checkout",
        "target_plan_id": "plus",
        "current_seat_quantity": 1,
        "target_seat_quantity": 2,
        "baseline_source_revision": 7,
        "response_payload": {
            "schema_version": "1.1",
            "quote": {
                "quote_id": "quote-1",
                "org_id": "org-1",
                "current_plan_id": "free",
                "target_plan_id": "plus",
                "current_seats": 1,
                "target_seats": 2,
                "application_mode": "checkout",
            },
        },
    }
    assert operations.operation is not None
    assert operations.operation.response_payload == {
        "schema_version": "1.1",
        "checkout_id": "checkout-1",
    }
    assert timeline.index("repository:create-intent") < timeline.index("gateway:checkout")


@pytest.mark.asyncio
async def test_plan_change_retry_reuses_the_pre_effect_baseline(enabled, monkeypatch) -> None:
    gateway = _PlanChangeGateway()
    operations = _Operations()
    operations.operation = BillingOperation(
        id="operation-1",
        org_id="org-1",
        kind="plan_change",
        status="pending",
        idempotency_key="desktop:plan-change:1",
        actor_user_id="user-1",
        target_plan_id="plus",
        current_seat_quantity=1,
        target_seat_quantity=2,
        quote_id="quote-1",
        baseline_source_revision=7,
        request_payload={"application_mode": "plan_change"},
    )
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)

    result = await plan_change(
        "org-1",
        QuoteApplyRequest(
            quote_id="quote-1",
        ),
        authorization="Bearer desktop-token",
        idempotency_key="desktop:plan-change:1",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner"),
        gateway=gateway,
    )

    assert [path for _, path, _ in gateway.calls] == [
        "/api/v1/billing/organizations/org-1/plan/change"
    ]
    assert gateway.calls[0][2]["body"] == {"quote_id": "quote-1"}
    assert operations.operation is not None
    assert operations.operation.baseline_source_revision == 7
    assert result["operation"]["state"] == "processing"


@pytest.mark.asyncio
async def test_checkout_rejects_a_second_operation_for_the_same_quote(
    enabled,
    monkeypatch,
) -> None:
    gateway = _CheckoutGateway()
    operations = _Operations()
    operations.operation = BillingOperation(
        id="operation-existing",
        org_id="org-1",
        kind="checkout",
        status="pending",
        idempotency_key="desktop:checkout:original",
        target_plan_id="plus",
        current_seat_quantity=1,
        target_seat_quantity=2,
        quote_id="quote-1",
        baseline_source_revision=7,
        request_payload={"application_mode": "checkout"},
    )
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)

    with pytest.raises(AppException) as caught:
        await checkout(
            "org-1",
            CheckoutRequest(plan_id="plus", seat_quantity=2, quote_id="quote-1"),
            authorization="Bearer desktop-token",
            idempotency_key="desktop:checkout:different",
            current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
            org_service=_Organizations("owner"),
            gateway=gateway,
        )

    assert caught.value.details["code"] == "billing_quote_already_linked"
    assert gateway.calls == []


@pytest.mark.asyncio
async def test_checkout_reuses_a_quote_linked_membership_operation(
    enabled,
    monkeypatch,
) -> None:
    gateway = _CheckoutGateway()
    operations = _Operations()
    operations.operation = BillingOperation(
        id="member-operation",
        org_id="org-1",
        kind="member_activation",
        status="quoted",
        idempotency_key="member-activation:user-2",
        target_seat_quantity=2,
        quote_id="quote-1",
    )
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)

    result = await checkout(
        "org-1",
        CheckoutRequest(
            plan_id="plus",
            seat_quantity=2,
            quote_id="quote-1",
            operation_id="member-operation",
        ),
        authorization="Bearer desktop-token",
        idempotency_key="desktop:checkout:member",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner"),
        gateway=gateway,
    )

    assert operations.values is None
    assert operations.operation is not None
    assert operations.operation.kind == "member_activation"
    assert operations.operation.request_payload["application_mode"] == "checkout"
    assert result["operation"]["id"] == "member-operation"
    assert result["operation"]["state"] == "processing"
    assert gateway.calls[-1][2]["body"] == {
        "plan_id": "plus",
        "seat_quantity": 2,
        "quote_id": "quote-1",
    }
    assert gateway.calls[-1][2]["idempotency_key"] == "member-activation:user-2"


@pytest.mark.asyncio
async def test_seat_quote_cannot_regress_an_operation_that_finishes_during_upstream_call(
    enabled,
    monkeypatch,
) -> None:
    gateway = _Gateway(
        {
            "quote_id": "quote-1",
            "org_id": "org-1",
            "current_plan_id": "plus",
            "target_plan_id": "plus",
            "current_seats": 1,
            "target_seats": 2,
            "application_mode": "seat_change",
        }
    )
    operations = _Operations()
    operations.operation = BillingOperation(
        id="member-operation",
        org_id="org-1",
        kind="member_activation",
        status="pending",
        idempotency_key="member-activation:user-2",
        target_seat_quantity=2,
    )
    operations.reject_nonterminal_update = True
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)

    with pytest.raises(AppException) as caught:
        await seat_quote(
            "org-1",
            SeatQuoteRequest(seat_quantity=2, operation_id="member-operation"),
            authorization="Bearer desktop-token",
            idempotency_key="desktop:seat-quote:member",
            current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
            org_service=_Organizations("owner"),
            gateway=gateway,
        )

    assert caught.value.details["code"] == "billing_operation_terminal"
    assert operations.operation.status == "pending"


@pytest.mark.asyncio
async def test_quote_requires_and_forwards_idempotency(enabled) -> None:
    gateway = _Gateway({"quote_id": "quote-1"})
    arguments = {
        "org_id": "org-1",
        "payload": PlanQuoteRequest(target_plan_id="plus", seat_quantity=2),
        "authorization": "Bearer desktop-token",
        "current_user": SimpleNamespace(user_id="user-1", email="owner@example.com"),
        "org_service": _Organizations("owner"),
        "gateway": gateway,
    }

    with pytest.raises(AppException) as missing:
        await plan_quote(**arguments, idempotency_key=None)
    assert missing.value.status_code == 400
    assert gateway.calls == []

    await plan_quote(**arguments, idempotency_key="desktop:plan-quote:1")
    assert gateway.calls[0][2]["idempotency_key"] == "desktop:plan-quote:1"


@pytest.mark.asyncio
async def test_billing_proxy_encodes_organization_path_segment(enabled) -> None:
    gateway = _Gateway({"org_id": "org/1"})

    await summary(
        "org/1",
        authorization="Bearer desktop-token",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner", "org/1"),
        gateway=gateway,
    )

    assert gateway.calls[0][1] == "/api/v1/billing/organizations/org%2F1/summary"


def test_billing_proxy_does_not_forward_private_upstream_details() -> None:
    translated = _translate(
        BillingGatewayError(
            409,
            {
                "error": {
                    "code": "quote_conflict",
                    "message": "Quote conflict",
                    "details": {
                        "minimum": 1,
                        "provider_subscription_id": "sub_private",
                    },
                }
            },
        )
    )

    assert translated.details["upstream_details"] == {"minimum": 1}


def test_usage_percent_has_explicit_zero_quota_semantics() -> None:
    assert _usage_percent(0, 0) == 0
    assert _usage_percent(1, 0) == 100
    assert _usage_percent(50, 100) == 50
    assert _usage_percent(1, None) is None


@pytest.mark.parametrize("terminal_status", ["confirmed", "failed", "canceled"])
def test_linked_seat_operation_cannot_regress_from_a_terminal_state(
    terminal_status: str,
) -> None:
    item = BillingOperation(
        id="operation-1",
        org_id="org-1",
        kind="member_activation",
        status=terminal_status,
        idempotency_key="member-activation:user-2",
        target_seat_quantity=2,
        quote_id="quote-1",
    )
    repository = SimpleNamespace(get_by_id=lambda org_id, operation_id: item)

    with pytest.raises(AppException) as caught:
        _seat_operation(
            repository=repository,
            org_id="org-1",
            operation_id="operation-1",
            target_seat_quantity=2,
            quote_id="quote-1",
        )

    assert caught.value.details["code"] == "billing_operation_terminal"


@pytest.mark.asyncio
async def test_retired_pack_only_allows_owner_to_stop_renewal(enabled) -> None:
    from src.platform.billing.models import AddOnChangeRequest
    from src.platform.billing.router import add_on

    gateway = _Gateway({"outcome": "pending_provider_confirmation", "target_quantity": 0})
    arguments = {
        "org_id": "org-1",
        "add_on_id": "agent_hours_100",
        "payload": AddOnChangeRequest(quantity=2),
        "authorization": "Bearer desktop-token",
        "current_user": SimpleNamespace(user_id="user-1", email="owner@example.com"),
        "gateway": gateway,
    }
    with pytest.raises(ForbiddenException):
        await add_on(**arguments, org_service=_Organizations("member"), idempotency_key="k-1")
    with pytest.raises(AppException):
        await add_on(**arguments, org_service=_Organizations("owner"), idempotency_key=None)
    assert gateway.calls == []

    with pytest.raises(AppException) as retired:
        await add_on(**arguments, org_service=_Organizations("owner"), idempotency_key="k-1")
    assert retired.value.status_code == 410 and gateway.calls == []
    arguments["payload"] = AddOnChangeRequest(quantity=0)
    result = await add_on(**arguments, org_service=_Organizations("owner"), idempotency_key="k-1")
    method, path, kwargs = gateway.calls[0]
    assert (method, path) == (
        "PUT",
        "/api/v1/billing/organizations/org-1/add-ons/agent_hours_100",
    )
    assert kwargs["body"] == {"quantity": 0}
    assert kwargs["idempotency_key"] == "k-1"
    assert result["target_quantity"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,computer", [("required", "legacy"), ("shadow", "rolling"), ("disabled", "rolling")]
)
async def test_v4_sales_require_real_computer_meter_but_cancellation_stays_open(
    enabled, monkeypatch, mode, computer
):
    monkeypatch.setattr(billing_router.settings, "APP_ENV", "staging")
    monkeypatch.setattr(billing_router.settings, "RUNTIME_METERING_MODE", mode)
    monkeypatch.setattr(billing_router.settings, "RUNTIME_COMPUTER_BILLING", computer)
    gateway = _Gateway({"schema_version": "1.2", "plans": [{"purchasable": True}]})
    assert not (await catalog(gateway=gateway))["plans"][0]["purchasable"]
    with pytest.raises(AppException) as error:
        billing_router._require_writes("org-1")
    assert error.value.status_code == 503
    billing_router._require_writes("org-1", cancellation=True)


@pytest.mark.asyncio
async def test_v4_hides_stale_catalog_and_rejects_runtime_charges(enabled):
    gateway = _Gateway(
        {
            "plans": [{"purchasable": True}],
            "add_ons": [{"id": "legacy"}],
            "runtime": {"top_up_packs": [{}], "overage_enabled": True},
        }
    )
    result = await catalog(gateway=gateway)
    assert not result["plans"][0]["purchasable"] and result["add_ons"] == []
    assert not result["runtime"]["overage_enabled"] and not result["runtime"]["top_up_packs"]
    for route, payload in (
        (billing_router.runtime_top_up, TopUpRequest(pack_id="legacy")),
        (
            billing_router.runtime_overage,
            RuntimeOverageRequest(enabled=True, monthly_limit_cents=100),
        ),
    ):
        with pytest.raises(AppException) as error:
            await route(
                "org-1",
                payload,
                authorization="Bearer test",
                idempotency_key="v4",
                current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
                org_service=_Organizations("owner"),
                gateway=gateway,
            )
        assert error.value.status_code == 410
    assert len(gateway.calls) == 1


class _ScheduledChangeGateway(_Gateway):
    """PuppyPay holding Enterprise for two, asked to apply `quote`."""

    def __init__(self, quote: dict, pending_plan_id: str | None = None) -> None:
        super().__init__()
        self.quote = {
            "quote_id": "quote-1",
            "org_id": "org-1",
            "current_plan_id": "enterprise",
            "current_seats": 2,
            "application_mode": "plan_change",
            **quote,
        }
        self.pending_plan_id = pending_plan_id

    async def request(self, method: str, path: str, **kwargs):
        self.calls.append((method, path, kwargs))
        if path.endswith("/summary"):
            return {
                "plan_id": "enterprise",
                "seat_quantity": 2,
                "pending_plan_id": self.pending_plan_id,
                "source_revision": 7,
            }
        return self.quote


async def _apply_plan_change(gateway: _Gateway, operations: _Operations, monkeypatch) -> dict:
    monkeypatch.setattr(billing_router, "BillingOperationRepository", lambda: operations)
    return await plan_change(
        "org-1",
        QuoteApplyRequest(quote_id="quote-1"),
        authorization="Bearer desktop-token",
        idempotency_key="desktop:plan-change:1",
        current_user=SimpleNamespace(user_id="user-1", email="owner@example.com"),
        org_service=_Organizations("owner"),
        gateway=gateway,
    )


@pytest.mark.asyncio
async def test_a_downgrade_scheduled_for_renewal_ends_when_puppypay_accepts_it(
    enabled, monkeypatch
) -> None:
    # Renewal publishes it under a quote of its own, so no entitlement would
    # ever confirm this operation; open, it would keep the plan page busy.
    gateway = _ScheduledChangeGateway(
        {"target_plan_id": "team", "target_seats": 2, "effective": "next_period"}
    )
    operations = _Operations()

    result = await _apply_plan_change(gateway, operations, monkeypatch)

    assert operations.operation.status == "confirmed"
    assert operations.operation.completed_at is not None
    assert result["operation"]["state"] == "succeeded"
    assert result["operation"]["terminal"] is True


@pytest.mark.asyncio
async def test_keep_current_plan_withdraws_the_scheduled_change(enabled, monkeypatch) -> None:
    gateway = _ScheduledChangeGateway(
        {"target_plan_id": "enterprise", "target_seats": 2, "effective": "now"},
        pending_plan_id="team",
    )
    operations = _Operations()

    result = await _apply_plan_change(gateway, operations, monkeypatch)

    assert [path for _, path, _ in gateway.calls][-1] == (
        "/api/v1/billing/organizations/org-1/plan/change"
    )
    assert operations.values["kind"] == "plan_change"
    assert result["operation"]["state"] == "succeeded"


@pytest.mark.asyncio
async def test_keep_current_plan_with_nothing_scheduled_changes_nothing(
    enabled, monkeypatch
) -> None:
    gateway = _ScheduledChangeGateway(
        {"target_plan_id": "enterprise", "target_seats": 2, "effective": "now"}
    )
    operations = _Operations()

    with pytest.raises(AppException) as caught:
        await _apply_plan_change(gateway, operations, monkeypatch)

    assert caught.value.details["code"] == "billing_quote_noop"
    assert operations.operation is None
    assert all(not path.endswith("/plan/change") for _, path, _ in gateway.calls)


@pytest.mark.asyncio
async def test_v4_computer_charges_follow_pay_even_across_renewal(monkeypatch):
    charges = [
        {"computer_id": "old", "kind": "computer.project", "units": 3},
        {"computer_id": "on", "kind": "computer.personal", "units": 8},
    ]

    class Computers:
        def running(self, org_id):
            if org_id == "offline":
                raise RuntimeError("unavailable")
            return [
                {
                    "computer_id": "on",
                    "running": True,
                    "state": "low",
                    "units": 500,
                    "kind": "computer.personal",
                },
                {
                    "computer_id": "new",
                    "running": True,
                    "state": "ok",
                    "units": 10,
                    "kind": "computer.project",
                },
            ]

    monkeypatch.setattr(billing_router, "ComputerUsageRepository", Computers)
    result = await billing_router._computer_usage("org", charges=charges)
    assert [(r["computer_id"], r["units"], r["state"]) for r in result] == [
        ("on", 8, "low"),
        ("old", 3, None),
        ("new", 0, "ok"),
    ]
    empty = await billing_router._computer_usage("org", charges=[])
    assert all(row["units"] == 0 for row in empty)
    offline = await billing_router._computer_usage("offline", charges=charges)
    assert [row["units"] for row in offline] == [8, 3]
