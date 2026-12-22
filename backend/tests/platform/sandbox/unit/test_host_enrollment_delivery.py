"""ADR-025 decision A: a new cloud computer carries a PuppyOne Host, which
enrolls itself with a one-time code. Each time a layered computer is ready
(moment 2/3) and its Host has not enrolled yet, the workspace hands the
machine a fresh code through the layer runner (``run.mjs host-enrollment``,
as root); once the machine has its Host the Cloud has no code to give."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.config import settings
from src.platform.sandbox import catalog
from src.platform.workspace.lifecycle import schedule_post_ready_provisioning
from src.platform.workspace.service import host_enrollment_deployment

ROW = {
    "id": "6f1d4c2a-0000-4000-8000-000000000001",
    "user_id": "1e8a6c52-2222-4b3a-9c3f-6b5a4c3d2e1f",
    "binding": {"provider": "sprites", "profile": "base", "artifact": "sha256:" + "a" * 64},
    "resource": {"provider": "sprites", "api_version": "v1", "resource_id": "pw-host",
                 "provisioning": "layers"},
}
ENROLLMENT = {"deployment": "https://api.puppyone.ai/api/v1",
              "code": "Zk3qJ8tW1nR5yB0cV7xM2pL9sD4fG6hK-aE_uI0oP3w"}


class Runtime:
    def __init__(self):
        self.calls: list[tuple[list[str], str | None]] = []

    async def run_layers(self, host, argv, *, stdin=None, timeout=120.0):
        self.calls.append((list(argv), stdin))
        if argv[0] == "status" or "--status" in argv:
            return json.dumps({"layers": {}, "plan_written_at": None})
        return ""

    async def aclose(self):
        pass


def _service(runtime, answers):
    issued = []

    async def host_enrollment(owner, machine):
        issued.append((owner, machine))
        return answers.pop(0) if answers else None

    service = SimpleNamespace(
        channel_factory=lambda row: SimpleNamespace(resource=row["resource"], runtime=runtime),
        desktop_entitled=AsyncMock(return_value=(False, "desktop_plan_required")),
        host_enrollment=host_enrollment,
    )
    return service, issued


async def _settle():
    for _ in range(20):
        await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_a_ready_computer_without_its_host_is_handed_a_fresh_code():
    runtime = Runtime()
    service, issued = _service(runtime, [dict(ENROLLMENT)])
    await schedule_post_ready_provisioning(service, ROW, org_id="org-1")
    await _settle()
    assert issued == [(ROW["user_id"], ROW["id"])]
    handed = [(argv, stdin) for argv, stdin in runtime.calls if argv[0] == "host-enrollment"]
    assert handed == [(["host-enrollment"], json.dumps(ENROLLMENT, separators=(",", ":"), sort_keys=True))]

    # Once the machine has its Host the Cloud has no code to give: nothing is handed.
    runtime.calls.clear()
    await schedule_post_ready_provisioning(service, ROW, org_id="org-1")
    await _settle()
    assert len(issued) == 2
    assert not any(argv[0] == "host-enrollment" for argv, _ in runtime.calls)


@pytest.mark.asyncio
async def test_no_code_where_the_host_layer_is_not_installed(monkeypatch):
    runtime = Runtime()
    service, issued = _service(runtime, [dict(ENROLLMENT)])
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "puppyone_host")
    await schedule_post_ready_provisioning(service, ROW, org_id="org-1")
    await _settle()
    assert issued == []
    # A computer that is not layered (older machines) is never handed one either.
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "")
    legacy = {**ROW, "resource": {"provider": "sprites", "api_version": "v1", "resource_id": "pw-old"}}
    await schedule_post_ready_provisioning(service, legacy, org_id="org-1")
    await _settle()
    assert issued == []


def test_every_linux_profile_carries_the_host():
    assert "puppyone_host" in catalog.FEATURES
    for name, profile in catalog.PROFILES.items():
        assert "puppyone_host" in profile.features, name


def test_the_host_enrolls_with_the_clouds_public_api(monkeypatch):
    monkeypatch.setattr(settings, "PUBLIC_URL", "https://api.puppyone.ai/")
    assert host_enrollment_deployment() == "https://api.puppyone.ai/api/v1"
    monkeypatch.setattr(settings, "PUBLIC_URL", "")
    assert host_enrollment_deployment() is None


async def test_ready_desktop_does_not_skip_retrying_a_missing_host():
    service, issued = _service(Runtime(), [dict(ENROLLMENT)])
    resource = dict(ROW["resource"], layers={"desktop": {"state": "ready"}})
    await schedule_post_ready_provisioning(
        service, dict(ROW, resource=resource), only_if_missing_desktop=True
    )
    await _settle()
    assert issued == [(ROW["user_id"], ROW["id"])]


@pytest.mark.parametrize("provider", ["sprites_v2", "sprites"])
async def test_split_vm_enrolls_only_with_an_explicit_personal_mount_receipt(provider):
    runtime = Runtime()
    service, issued = _service(runtime, [dict(ENROLLMENT)])
    channel = SimpleNamespace(connect=AsyncMock(), close=AsyncMock(), control=AsyncMock())
    service.channel_factory = lambda row: channel
    row = dict(
        ROW,
        binding=dict(ROW["binding"], provider=provider),
        resource={"provider": provider, "host_export": {"host_bootstrap": 1}},
        workbench_kind="personal_agent",
        state="running",
    )
    for other in [
        dict(row, workbench_kind="project_host"),
        dict(row, workbench_kind="external_agent"),
        dict(row, resource={"host_export": {}}),
        dict(row, host_device_id="enrolled"),
    ]:
        await schedule_post_ready_provisioning(service, other)
    assert not issued
    await schedule_post_ready_provisioning(service, row)
    await _settle()
    assert issued == [(ROW["user_id"], ROW["id"])]
    channel.control.assert_awaited_once_with("host-enrollment", ENROLLMENT, timeout=30)
    channel.close.assert_awaited_once()
    assert "code" not in str(row)


@pytest.mark.parametrize(
    ("role", "devices", "worker_enrollment", "issued"),
    [
        ("agent_worker", False, True, True),
        ("agent_worker", False, False, False),
        ("api", True, False, True),
        ("api", False, True, False),
        ("ssh_gateway", False, True, False),
    ],
)
async def test_worker_enrollment_does_not_require_gateway_keys(
    monkeypatch, role, devices, worker_enrollment, issued
):
    from unittest.mock import Mock

    from src.platform.hosts import enrollment
    from src.platform.workspace.service import WorkbenchService

    monkeypatch.setattr(settings, "SERVICE_ROLE", role)
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", devices)
    monkeypatch.setattr(settings, "CLOUD_AGENT_HOST_ENROLLMENT_ENABLED", worker_enrollment)
    monkeypatch.setattr(settings, "PUBLIC_URL", "https://qubits.example.invalid")
    monkeypatch.setattr(settings, "HOST_SSH_CA_PRIVATE_KEY", "")
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", "")
    issue = Mock(return_value="one-time-code")
    monkeypatch.setattr(enrollment, "HostEnrollments", lambda: SimpleNamespace(issue=issue))
    svc = WorkbenchService.__new__(WorkbenchService)
    result = await svc.host_enrollment(ROW["user_id"], ROW["id"])
    if issued:
        assert result == {"deployment": "https://qubits.example.invalid/api/v1", "code": "one-time-code"}
        issue.assert_called_once_with(ROW["user_id"], ROW["id"])
    else:
        assert result is None
        issue.assert_not_called()
