"""Unit tests for Cloud Computer Desktop paid entitlement gate & in-place apply_now upgrades."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.platform.entitlements.models import EntitlementSnapshot
from src.platform.workspace.desktop_access import check_desktop_entitled
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.service import WorkbenchService

DESKTOP_DIGEST = "registry.fly.io/puppyone-sandbox@sha256:" + "d" * 64
BASE_DIGEST = "registry.fly.io/puppyone-sandbox@sha256:" + "b" * 64


class FakeEntitlements:
    def __init__(self, snapshot: EntitlementSnapshot | None, *, enabled: bool = True):
        self.enabled = enabled
        self._snapshot = snapshot

    def get_snapshot(self, org_id: str) -> EntitlementSnapshot:
        assert self._snapshot is not None
        return self._snapshot


class FakeGateway:
    def __init__(self, responses: dict[str, dict]):
        self._responses = responses
        self.calls: list[tuple[str, str]] = []

    async def request(self, method: str, path: str, **kwargs):
        self.calls.append((method, path))
        return self._responses.get(path, {})


@pytest.mark.asyncio
async def test_desktop_entitlement_allows_paid_plan_and_rejects_unpaid_free_user(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID", True)
    monkeypatch.setattr(settings, "PUPPYPAY_BASE_URL", "https://pay.example.test")

    paid_snapshot = EntitlementSnapshot(org_id="org-1", plan_id="plus", status="active")
    ok, reason = await check_desktop_entitled(
        user_id="user-1",
        org_id="org-1",
        entitlements=FakeEntitlements(paid_snapshot),
        gateway=FakeGateway({}),
    )
    assert (ok, reason) == (True, "paid_plan")

    free_snapshot = EntitlementSnapshot(org_id="org-free", plan_id="free", status="free")
    trial_only_gateway = FakeGateway(
        {
            "/api/v1/billing/organizations/org-free/usage": {
                "runtime": {
                    "postpaid_available_units": 0,
                    "buckets": [{"source_type": "included", "available_units": 500}],
                }
            },
            "/api/v1/ai/balance": {
                "balance_micro_usd": 1_000_000,
                "trial_granted_micro_usd": 1_000_000,
            },
        }
    )
    ok, reason = await check_desktop_entitled(
        user_id="user-free",
        org_id="org-free",
        entitlements=FakeEntitlements(free_snapshot),
        gateway=trial_only_gateway,
    )
    assert (ok, reason) == (False, "desktop_plan_required")


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_source", ["snapshot", "usage", "balance"])
async def test_desktop_lookup_failure_does_not_recommend_purchase(monkeypatch, failed_source):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID", True)
    service = FakeEntitlements(EntitlementSnapshot(org_id="org", plan_id="free", status="free"))
    if failed_source == "snapshot":
        service.get_snapshot = Mock(side_effect=OSError("unavailable"))

    async def request(method, path, **kwargs):
        if path.endswith("/" + failed_source):
            raise OSError("unavailable")
        return {}

    with pytest.raises(WorkspaceError) as exc:
        await check_desktop_entitled(
            user_id="user",
            org_id="org",
            entitlements=service,
            gateway=SimpleNamespace(request=request),
        )
    assert exc.value.status_code == 503
    assert exc.value.code == "desktop_entitlement_unavailable"
    assert exc.value.detail["retryable"] is True


@pytest.mark.asyncio
async def test_confirmed_credit_grant_still_works_when_another_lookup_fails(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID", True)
    service = FakeEntitlements(None)
    service.get_snapshot = Mock(side_effect=OSError("unavailable"))
    gateway = FakeGateway(
        {"/api/v1/ai/balance": {"balance_micro_usd": 5, "trial_granted_micro_usd": 0}}
    )
    assert await check_desktop_entitled(
        user_id="user", org_id="org", entitlements=service, gateway=gateway
    ) == (True, "ai_top_up")


@pytest.mark.asyncio
async def test_desktop_entitlement_allows_topped_up_ai_or_runtime_credits(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID", True)
    monkeypatch.setattr(settings, "PUPPYPAY_BASE_URL", "https://pay.example.test")
    free_snapshot = EntitlementSnapshot(org_id="org-free", plan_id="free", status="free")

    ai_topup = FakeGateway(
        {
            "/api/v1/billing/organizations/org-free/usage": {"runtime": {"buckets": []}},
            "/api/v1/ai/balance": {
                "balance_micro_usd": 6_000_000,
                "trial_granted_micro_usd": 1_000_000,
            },
        }
    )
    assert await check_desktop_entitled(
        user_id="user-1",
        org_id="org-free",
        entitlements=FakeEntitlements(free_snapshot),
        gateway=ai_topup,
    ) == (True, "ai_top_up")

    runtime_topup = FakeGateway(
        {
            "/api/v1/billing/organizations/org-free/usage": {
                "runtime": {
                    "buckets": [{"source_type": "top_up", "available_units": 1000}],
                }
            },
            "/api/v1/ai/balance": {"balance_micro_usd": 0, "trial_granted_micro_usd": 0},
        }
    )
    assert await check_desktop_entitled(
        user_id="user-1",
        org_id="org-free",
        entitlements=FakeEntitlements(free_snapshot),
        gateway=runtime_topup,
    ) == (True, "runtime_top_up")


@pytest.mark.asyncio
async def test_desktop_entitlement_stays_open_when_billing_disabled(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DESKTOP_REQUIRE_PAID", True)
    monkeypatch.setattr(settings, "PUPPYPAY_BASE_URL", "")
    ok, reason = await check_desktop_entitled(
        user_id="local-user",
        org_id="local-org",
        entitlements=FakeEntitlements(None, enabled=False),
    )
    assert (ok, reason) == (True, "billing_disabled")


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
        name = "fly"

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
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_DESKTOP_IMAGE", DESKTOP_DIGEST)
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
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": BASE_DIGEST},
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
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_DESKTOP_IMAGE", DESKTOP_DIGEST)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "fly")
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
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": BASE_DIGEST},
        "resource": {"resource_id": "m-old", "volume_id": "vol-keep", "image_id": BASE_DIGEST},
        "sandbox_settings": {},
    }
    service, _repo, hosts = _make_service(row, busy=False, entitled=True)
    updated = await service.set_sandbox_settings(
        "user-1", "proj-1", {"desktop": True}, apply_now=True
    )
    from src.platform.sandbox import get_catalog

    assert updated["binding"] == {
        "provider": "fly",
        "profile": "personal_agent",
        "artifact": DESKTOP_DIGEST,
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "offering": "fly/debian-12/x86_64",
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
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_DESKTOP_IMAGE", DESKTOP_DIGEST)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "fly")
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
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": BASE_DIGEST},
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
