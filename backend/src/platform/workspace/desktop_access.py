"""Subscription admission for streamed screens, independent of compute and AI credit."""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.authorization.repository import ProjectMembershipRepository
from src.platform.entitlements.models import EntitlementSnapshot
from src.platform.entitlements.service import EntitlementService
from src.platform.organization.repository import OrganizationRepository

from .errors import WorkspaceError

logger = logging.getLogger(__name__)

# Previously published paid plans, including grandfathered subscriptions. Never
# infer a paid plan from an arbitrary non-Free string or a desktop preview flag.
_PAID_PLANS = frozenset({"team_v2", "enterprise_v2", "personal", "team", "enterprise"})
_STREAM_STATUSES = frozenset({"active", "change_pending", "cancel_scheduled"})


def _grants_screen(snapshot: EntitlementSnapshot) -> bool:
    now = datetime.now(UTC)
    end = snapshot.current_period_end
    return (
        snapshot.source == "puppypay"
        and snapshot.plan_id in _PAID_PLANS
        and snapshot.status in _STREAM_STATUSES
        and snapshot.seat_quantity > 0
        and snapshot.effective_at is not None
        and snapshot.effective_at <= now
        and end is not None
        and end > now
        and (snapshot.effective_until is None or snapshot.effective_until > now)
    )


def _unavailable() -> WorkspaceError:
    return WorkspaceError(
        503,
        {
            "code": "desktop_entitlement_unavailable",
            "message": "Could not verify screen access. Please try again.",
            "retryable": True,
        },
    )


def _screen_access(user_id: str, *, personal: bool, org_id: str | None = None) -> bool:
    # A Cloud Computer belongs to one Space. Two personal devices have no
    # project context: use any billable seat of their authenticated owner.
    if not user_id or (not personal and not org_id):
        return False
    # Machine/device proofs, project access and the Host grant are still
    # required by the calling gateways. Only the commercial seat check changes.
    if settings.SCREEN_ADMISSION == "membership":
        if settings.ENTITLEMENTS_MODE != "disabled":
            raise _unavailable()
        try:
            spaces = OrganizationRepository().membership_ids(user_id)
        except Exception as exc:
            raise _unavailable() from exc
        return any(spaces) if personal else org_id in spaces
    if settings.ENTITLEMENTS_MODE != "db":
        raise _unavailable()
    try:
        organizations = OrganizationRepository()
        org_ids = organizations.membership_ids(user_id) if personal else [org_id]
        memberships = ProjectMembershipRepository()
        entitlements = EntitlementService()
    except Exception as exc:
        raise _unavailable() from exc
    incomplete = False
    for space in org_ids:
        if not space:
            continue
        try:
            snapshot = entitlements.fresh_snapshot(space)
            if (
                snapshot.org_id == space
                and _grants_screen(snapshot)
                and memberships.is_billable_organization_member(space, user_id)
            ):
                # A disabled/shadow seat gate can leave more billable users than
                # purchased seats. Without individual assignments we cannot tell
                # whose seat is funded. Never turn one seat into unlimited streams.
                if 0 < organizations.verified_billable_count(space) <= snapshot.seat_quantity:
                    return True
                incomplete = True
        except Exception:
            # One unavailable Space must not hide another confirmed paid seat.
            logger.warning("screen_entitlement_unavailable", extra={"org_id": space})
            incomplete = True
    if incomplete:
        raise _unavailable()
    return False


def personal_screen_entitled(owner: str) -> bool:
    return _screen_access(owner, personal=True)


async def check_desktop_entitled(*, user_id: str, org_id: str | None) -> tuple[bool, str]:
    if await run_blocking(_screen_access, user_id, personal=False, org_id=org_id):
        return True, "membership" if settings.SCREEN_ADMISSION == "membership" else "paid_plan"
    return False, "membership_required" if settings.SCREEN_ADMISSION == "membership" else "desktop_plan_required"
