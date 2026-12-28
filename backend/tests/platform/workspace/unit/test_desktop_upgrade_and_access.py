"""Unit tests for Cloud Computer Desktop paid entitlement gate & in-place apply_now upgrades."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.platform.entitlements.models import EntitlementSnapshot
from src.platform.organization.repository import OrganizationRepository
from src.platform.workspace import desktop_access
from src.platform.workspace.desktop_access import check_desktop_entitled, personal_screen_entitled
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.service import WorkbenchService

DESKTOP_DIGEST = "registry.fly.io/puppyone-sandbox@sha256:" + "d" * 64
BASE_DIGEST = "registry.fly.io/puppyone-sandbox@sha256:" + "b" * 64


@pytest.fixture
def seat(monkeypatch):
    monkeypatch.setattr(settings, "ENTITLEMENTS_MODE", "db")
    now = datetime.now(UTC)
    snapshot = EntitlementSnapshot(
        org_id="paid",
        plan_id="team_v2",
        status="active",
        source="puppypay",
        seat_quantity=1,
        effective_at=now - timedelta(days=1),
        current_period_end=now + timedelta(days=1),
        entitlements={"features": {"sandbox.desktop": True}},
    )
    orgs, members, entitlements = Mock(), Mock(), Mock()
    orgs.membership_ids.return_value = ["paid"]
    orgs.verified_billable_count.return_value = 1
    members.is_billable_organization_member.return_value = True
    entitlements.fresh_snapshot.return_value = snapshot
    monkeypatch.setattr(desktop_access, "OrganizationRepository", lambda: orgs)
    monkeypatch.setattr(desktop_access, "ProjectMembershipRepository", lambda: members)
    monkeypatch.setattr(desktop_access, "EntitlementService", lambda: entitlements)
    return SimpleNamespace(**locals())


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["active", "change_pending", "cancel_scheduled"])
@pytest.mark.parametrize("plan_id", ["team_v2", "enterprise_v2"])
async def test_personal_uses_any_paid_seat_but_cloud_requires_its_own_space(seat, status, plan_id):
    seat.snapshot.plan_id = plan_id
    seat.snapshot.status = status
    seat.orgs.membership_ids.return_value = ["free", "paid"]
    free = seat.snapshot.model_copy(update={"org_id": "free", "plan_id": "free"})
    seat.entitlements.fresh_snapshot.side_effect = {"free": free, "paid": seat.snapshot}.__getitem__
    assert personal_screen_entitled("user")
    seat.members.is_billable_organization_member.assert_called_once_with("paid", "user")
    assert await check_desktop_entitled(user_id="user", org_id="paid") == (True, "paid_plan")
    for org in ("free", None):
        assert await check_desktop_entitled(user_id="user", org_id=org) == (
            False,
            "desktop_plan_required",
        )
    seat.members.is_billable_organization_member.return_value = False
    assert not personal_screen_entitled("user")
    assert not (await check_desktop_entitled(user_id="user", org_id="paid"))[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fields",
    [
        {"status": state}
        for state in (
            "free",
            "trialing",
            "past_due",
            "revoked",
            "disputed",
            "checkout_pending",
            "unknown",
        )
    ]
    + [
        {"source": "local"},
        {"plan_id": "free"},
        {"plan_id": "unknown"},
        {"seat_quantity": 0},
        {"current_period_end": None},
        {"current_period_end": datetime.now(UTC)},
        {"effective_until": datetime.now(UTC)},
        {"effective_at": datetime.now(UTC) + timedelta(days=1)},
    ],
)
async def test_preview_or_credits_do_not_substitute_for_a_subscription(seat, fields):
    seat.entitlements.fresh_snapshot.return_value = seat.snapshot.model_copy(update=fields)
    assert not personal_screen_entitled("user")
    assert not (await check_desktop_entitled(user_id="user", org_id="paid"))[0]


def test_personal_seat_in_another_space_survives_one_unavailable_projection(seat):
    seat.orgs.membership_ids.return_value = ["offline", "paid"]
    seat.entitlements.fresh_snapshot.side_effect = [OSError("unavailable"), seat.snapshot]
    assert personal_screen_entitled("user")


def test_no_owner_only_fallback_when_editor_count_is_unavailable(monkeypatch, seat):
    monkeypatch.setattr(settings, "SEAT_BILLING_MODE", "disabled")
    client = Mock()
    client.rpc.side_effect = OSError("unavailable")
    seat.orgs.verified_billable_count = OrganizationRepository(client).verified_billable_count
    with pytest.raises(WorkspaceError) as exc:
        personal_screen_entitled("user")
    assert exc.value.status_code == 503
    client.table.assert_not_called()


def test_one_seat_cannot_cover_unlimited_members(seat):
    seat.orgs.verified_billable_count.return_value = 2
    with pytest.raises(WorkspaceError) as exc:
        personal_screen_entitled("user")
    assert exc.value.status_code == 503


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["disabled", "local", "db"])
async def test_no_projection_is_not_an_upgrade_prompt(monkeypatch, seat, mode):
    monkeypatch.setattr(settings, "ENTITLEMENTS_MODE", mode)
    seat.entitlements.fresh_snapshot.side_effect = OSError("unavailable")
    with pytest.raises(WorkspaceError) as exc:
        await check_desktop_entitled(user_id="user", org_id="paid")
    assert exc.value.status_code == 503
    assert exc.value.code == "desktop_entitlement_unavailable"
    with pytest.raises(WorkspaceError):
        personal_screen_entitled("user")


def _make_service(row, *, busy=False, entitled=True):
    repo = SimpleNamespace(
        context=Mock(
            return_value={
                "facts": {"org_id": "org-1"},
                "revision": {"v": 1},
                "workbench": row,
            }
        ),
        default=Mock(return_value=row),
        personal_agent=Mock(return_value=row),
        personal_agent_get=Mock(return_value=row),
        set_sandbox_settings=Mock(
            side_effect=lambda r, merged, rev, **kw: {**r, "sandbox_settings": merged}
        ),
        has_active_occupants=Mock(return_value=busy),
        update_binding_and_resource=Mock(
            side_effect=lambda r, binding, resource: {
                **r,
                "binding": binding,
                "resource": resource,
                "version": r["version"] + 1,
            }
        ),
        project_collab_mode=Mock(return_value=None),
    )
    auth = SimpleNamespace(authorize_facts=Mock(return_value=SimpleNamespace(org_id="org-1")))

    class FakeProvider:
        name = "sprites_v2"

        def artifact(self, image):
            return DESKTOP_DIGEST

        async def preflight(self, artifact):
            return None

        async def replace_compute(self, host):
            host.resource = {
                **host.resource,
                "resource_id": "machine-desktop-new",
                "image_id": host.artifact,
            }

        async def aclose(self):
            return None

    provider = FakeProvider()
    created_hosts = []

    def channel_factory(upgraded_row):
        host = SimpleNamespace(
            resource=dict(upgraded_row["resource"]),
            artifact=upgraded_row["binding"]["artifact"],
            runtime=provider,
            upgraded_row=upgraded_row,
        )
        created_hosts.append(host)
        return host

    service = WorkbenchService(
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        repository=repo,
        authorization=auth,
        channel_factory=channel_factory,
        providers=lambda name=None: provider,
    )
    service.desktop_entitled = AsyncMock(
        return_value=(entitled, "paid_plan" if entitled else "desktop_plan_required")
    )
    service.lifecycle._save_work = AsyncMock()
    service.lifecycle.ready = AsyncMock()
    service.channels.invalidate = AsyncMock()
    service.request_open = AsyncMock(side_effect=lambda u, p, r: {**r, "state": "resuming"})
    return service, repo, created_hosts


@pytest.mark.asyncio
async def test_set_sandbox_settings_rejects_unpaid_desktop_with_402(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", DESKTOP_DIGEST)
    row = {
        "id": "wb-personal-1",
        "generation": "gen-1",
        "user_id": "user-1",
        "project_id": "proj-1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "agent_registration_id": None,
        "state": "running",
        "version": 1,
        "binding": {"provider": "sprites_v2", "profile": "personal_agent", "artifact": BASE_DIGEST},
        "resource": {"resource_id": "m-old", "volume_id": "vol-1", "image_id": BASE_DIGEST},
        "sandbox_settings": {},
    }
    service, repo, _ = _make_service(row, entitled=False)
    with pytest.raises(WorkspaceError) as exc_info:
        await service.set_sandbox_settings("user-1", "proj-1", {"desktop": True}, apply_now=True)
    assert exc_info.value.status_code == 402
    assert exc_info.value.detail["code"] == "desktop_plan_required"
    repo.set_sandbox_settings.assert_not_called()


@pytest.mark.asyncio
async def test_apply_now_upgrades_idle_running_personal_agent_preserving_volume(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", DESKTOP_DIGEST)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    row = {
        "id": "wb-personal-1",
        "generation": "gen-1",
        "user_id": "user-1",
        "project_id": "proj-1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "agent_registration_id": None,
        "state": "running",
        "version": 3,
        "binding": {"provider": "sprites_v2", "profile": "personal_agent", "artifact": BASE_DIGEST},
        "resource": {"resource_id": "m-old", "volume_id": "vol-keep", "image_id": BASE_DIGEST},
        "sandbox_settings": {},
    }
    service, _repo, hosts = _make_service(row, busy=False, entitled=True)
    updated = await service.set_sandbox_settings(
        "user-1", "proj-1", {"desktop": True}, apply_now=True
    )
    from src.platform.sandbox import get_catalog

    assert updated["binding"] == {
        "provider": "sprites_v2",
        "profile": "personal_agent",
        "artifact": DESKTOP_DIGEST,
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "binding_version": 2,
        "target_id": "sprites-v2",
        "topology": "host_and_agents",
        "workspace_link": "provider_service",
        "transport": "provider_exec",
        "artifact_kind": "oci",
        "api_version": "v2",
        "offering": "sprites_v2/debian-12/x86_64",
        "catalog_version": get_catalog().catalog_version,
    }
    assert updated["resource"]["volume_id"] == "vol-keep"
    assert updated["resource"]["resource_id"] == "machine-desktop-new"
    assert updated["resource"]["image_id"] == DESKTOP_DIGEST
    assert updated["version"] == 4
    service.lifecycle._save_work.assert_awaited_once()
    service.channels.invalidate.assert_awaited_once_with("wb-personal-1")
    service.lifecycle.ready.assert_awaited_once()
    assert len(hosts) == 1


@pytest.mark.asyncio
async def test_apply_now_opens_unprovisioned_personal_agent_when_retired(monkeypatch):
    row = {
        "id": "wb-personal-new",
        "generation": "gen-1",
        "user_id": "user-1",
        "project_id": "proj-1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "agent_registration_id": None,
        "state": "retired",
        "version": 1,
        "binding": None,
        "resource": None,
        "sandbox_settings": {},
    }
    service, _repo, hosts = _make_service(row, busy=False, entitled=True)
    opened = {**row, "state": "allocating", "open_requested": True}
    service.open_personal_agent = AsyncMock(return_value=opened)
    result = await service.set_sandbox_settings(
        "user-1", "proj-1", {"desktop": True}, apply_now=True
    )
    assert result["state"] == "allocating"
    service.open_personal_agent.assert_awaited_once_with("user-1", "proj-1")
    assert hosts == []


@pytest.mark.asyncio
async def test_apply_now_refuses_busy_workbench_with_409(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", DESKTOP_DIGEST)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    row = {
        "id": "wb-personal-1",
        "generation": "gen-1",
        "user_id": "user-1",
        "project_id": "proj-1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "agent_registration_id": None,
        "state": "running",
        "version": 3,
        "binding": {"provider": "sprites_v2", "profile": "personal_agent", "artifact": BASE_DIGEST},
        "resource": {"resource_id": "m-old", "volume_id": "vol-keep", "image_id": BASE_DIGEST},
        "sandbox_settings": {},
    }
    service, repo, hosts = _make_service(row, busy=True, entitled=True)
    with pytest.raises(WorkspaceError) as exc_info:
        await service.set_sandbox_settings("user-1", "proj-1", {"desktop": True}, apply_now=True)
    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["code"] == "workbench_busy"
    assert hosts == []
    repo.update_binding_and_resource.assert_not_called()


@pytest.mark.asyncio
async def test_membership_screen_admission_is_explicit_scoped_and_fail_closed(seat, monkeypatch):
    monkeypatch.setattr(settings, "SCREEN_ADMISSION", "membership")
    with pytest.raises(WorkspaceError):
        personal_screen_entitled("user")  # Cannot override a managed subscription.
    monkeypatch.setattr(settings, "ENTITLEMENTS_MODE", "disabled")
    assert personal_screen_entitled("user")
    assert await check_desktop_entitled(user_id="user", org_id="paid") == (True, "membership")
    assert await check_desktop_entitled(user_id="user", org_id="other") == (False, "membership_required")
    seat.orgs.membership_ids.return_value = []
    assert not personal_screen_entitled("user")
    seat.orgs.membership_ids.side_effect = RuntimeError("directory down")
    with pytest.raises(WorkspaceError) as error:
        personal_screen_entitled("user")
    assert error.value.status_code == 503
    seat.entitlements.fresh_snapshot.assert_not_called()
