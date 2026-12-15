"""Paid plan / top-up access check for the Cloud Computer Desktop (Screen) profile."""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote

import httpx

from src.config import settings
from src.exceptions import AppException
from src.infra.execution.runner import run_blocking
from src.platform.billing.gateway import BillingGatewayError, PuppyPayGateway
from src.platform.entitlements.service import EntitlementService

from .errors import WorkspaceError

logger = logging.getLogger(__name__)

_UNPAID_PLAN_IDS = frozenset({"", "free"})
_INACTIVE_STATUSES = frozenset({"free", "checkout_pending", "revoked", "canceled", "cancelled"})
_TOP_UP_BUCKET_KINDS = frozenset({"top_up", "topup", "runtime_top_up", "purchased", "paid"})


def _snapshot_grants_desktop(snapshot: Any) -> tuple[bool, str | None]:
    features = (getattr(snapshot, "entitlements", None) or {}).get("features") or {}
    if features.get("sandbox.desktop") is True:
        return True, "entitlement_feature"
    plan_id = str(getattr(snapshot, "plan_id", "") or "").strip().lower()
    status = str(getattr(snapshot, "status", "") or "").strip().lower()
    if plan_id not in _UNPAID_PLAN_IDS and status not in _INACTIVE_STATUSES:
        return True, "paid_plan"
    return False, None


def _runtime_usage_has_top_up(payload: dict[str, Any] | None) -> bool:
    if not isinstance(payload, dict):
        return False
    runtime = payload.get("runtime") if isinstance(payload.get("runtime"), dict) else payload
    if int(runtime.get("postpaid_available_units") or 0) > 0:
        return True
    buckets = runtime.get("buckets")
    if not isinstance(buckets, list):
        return False
    for bucket in buckets:
        if not isinstance(bucket, dict):
            continue
        kind = (
            str(
                bucket.get("source_type")
                or bucket.get("source_kind")
                or bucket.get("bucket_type")
                or bucket.get("kind")
                or ""
            )
            .strip()
            .lower()
        )
        ref = str(bucket.get("source_reference") or "").strip().lower()
        units = max(
            int(bucket.get("available_units") or 0),
            int(bucket.get("granted_units") or 0),
        )
        if units > 0 and (
            kind in _TOP_UP_BUCKET_KINDS or ref.startswith(("top_up:", "topup:", "purchase:"))
        ):
            return True
    return False


def _ai_balance_has_top_up(payload: dict[str, Any] | None) -> bool:
    if not isinstance(payload, dict):
        return False
    balance = int(payload.get("balance_micro_usd") or 0)
    trial = int(payload.get("trial_granted_micro_usd") or 0)
    return balance > 0 and balance > trial


async def check_desktop_entitled(
    *,
    user_id: str,
    org_id: str | None,
    entitlements: EntitlementService | None = None,
    gateway: PuppyPayGateway | None = None,
) -> tuple[bool, str]:
    """Return ``(entitled, reason)`` for enabling Cloud Computer Desktop/Screen.

    A customer qualifies when their organization holds an active paid plan OR
    they have topped up paid runtime / AI credits beyond free trial grants.
    Local/self-hosted deployments with billing disabled stay open.
    """
    if not settings.CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID:
        return True, "policy_open"

    entitlement_service = entitlements or EntitlementService()
    has_gateway = gateway is not None or bool((settings.PUPPYPAY_BASE_URL or "").strip())
    enforcement_mode = getattr(entitlement_service, "general_enforcement_mode", "required")
    if (not entitlement_service.enabled or enforcement_mode == "disabled") and gateway is None:
        return True, "billing_disabled"

    # Any confirmed grant suffices. A failed lookup cannot establish that the
    # customer has no qualifying plan or credits.
    incomplete = False
    if org_id and entitlement_service.enabled:
        try:
            snapshot = await run_blocking(entitlement_service.get_snapshot, org_id)
        except (AppException, httpx.HTTPError, OSError):
            incomplete = True
            logger.debug("desktop_entitlement_snapshot_unavailable", extra={"org_id": org_id})
        else:
            granted, reason = _snapshot_grants_desktop(snapshot)
            if granted and reason:
                return True, reason

    if has_gateway:
        billing_gateway = gateway or PuppyPayGateway()
        if org_id:
            try:
                usage = await billing_gateway.request(
                    "GET",
                    f"/api/v1/billing/organizations/{quote(str(org_id), safe='')}/usage",
                    actor_user_id=user_id,
                )
            except (BillingGatewayError, ValueError, httpx.HTTPError, OSError):
                incomplete = True
                logger.debug("desktop_runtime_usage_check_failed", extra={"org_id": org_id})
            else:
                if _runtime_usage_has_top_up(usage):
                    return True, "runtime_top_up"

        try:
            ai_balance = await billing_gateway.request(
                "GET",
                "/api/v1/ai/balance",
                actor_user_id=user_id,
            )
        except (BillingGatewayError, ValueError, httpx.HTTPError, OSError):
            incomplete = True
            logger.debug("desktop_ai_balance_check_failed", extra={"user_id": user_id})
        else:
            if _ai_balance_has_top_up(ai_balance):
                return True, "ai_top_up"

    if incomplete:
        raise WorkspaceError(
            503,
            {
                "code": "desktop_entitlement_unavailable",
                "message": "Could not verify Cloud Screen access. Please try again.",
                "retryable": True,
            },
        )
    return False, "desktop_plan_required"
