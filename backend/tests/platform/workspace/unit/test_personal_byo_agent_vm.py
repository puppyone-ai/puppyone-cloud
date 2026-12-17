"""Unit tests for Personal BYO Agent VMs on Tier 2 (fly_host_export)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest

from src.config import settings
from src.platform.sandbox import PROFILES, profile_artifact
from src.platform.sandbox.providers.fly.naming import (
    dedicated,
    isolated_app,
    shared_dedicated_network,
    workspace_app,
)
from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.lifecycle import WorkbenchLifecycle, meter_source, new_binding
from src.platform.workspace.service import WorkbenchService
from src.utils import member_offboarding


def _personal_row(*, user_id="user-alice", host_id=None, state="running", internet_access=True):
    host_id = host_id or str(uuid4())
    return {
        "id": str(uuid4()),
        "generation": str(uuid4()),
        "user_id": user_id,
        "project_id": "proj-1",
        "is_default": False,
        "agent_registration_id": None,
        "workbench_kind": "personal_agent",
        "collaboration_mode": "fly_host_export",
        "host_workbench_id": host_id,
        "internet_access": internet_access,
        "state": state,
        "target_ref": "refs/heads/workspace",
        "binding": {
            "provider": "fly",
            "profile": "personal_agent",
            "artifact": "registry/agent@sha256:" + "a" * 64,
        },
        "resource": None,
    }


def test_personal_agent_profile_persists_home_and_uses_base_image(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", "base-image")
    provider = SimpleNamespace(name="fly", artifact=Mock(return_value="base-image"))

    from src.platform.sandbox import get_catalog

    row = _personal_row()
    binding = new_binding(provider, row, host_row={"binding": {"provider": "fly"}})
    assert binding == {
        "provider": "fly",
        "profile": "personal_agent",
        "artifact": "base-image",
        "platform": "linux",
        "os_version": "debian-12",
        "arch": "x86_64",
        "offering": "fly/debian-12/x86_64",
        "catalog_version": get_catalog().catalog_version,
    }
    assert PROFILES["personal_agent"].persist_paths == ("/home/node",)
    assert profile_artifact(PROFILES["personal_agent"], provider) == "base-image"
    assert meter_source(row) == "personal_agent"


def test_personal_agent_channel_mounts_host_export_persists_home_and_allows_controlled_egress(
    monkeypatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", "shared-fly")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_ORG", "puppy-org")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_HOST_EXPORT_PROTOCOL", "nfs_ganesha")

    host_id = str(uuid4())
    row = _personal_row(host_id=host_id)
    ch = WorkbenchChannel(row)

    assert ch.resource["app"] == workspace_app(host_id)
    assert dedicated(ch.resource) is False
    assert shared_dedicated_network(ch.resource) is True
    assert isolated_app(ch.resource) is True
    assert ch.allow_shared_network_internet is True
    assert ch.workspace_mount_env == {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": "fly_host_export",
        "PUPPYONE_HOST_EXPORT_PROTOCOL": "nfs_ganesha",
        "PUPPYONE_PERSIST_HOME": "1",
    }


@pytest.mark.asyncio
async def test_fly_provider_opens_internet_for_personal_agent_but_keeps_external_agent_sealed(
    monkeypatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_TOKEN", "fly-test-token")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", "shared-fly")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_ORG", "puppy-org")

    captured_envs = []

    def handle(request):
        if request.method == "POST" and request.url.path.endswith("/machines"):
            body = request.read()
            import json

            payload = json.loads(body)
            captured_envs.append(payload["config"]["env"])
            return httpx.Response(200, json={"id": f"mach-{len(captured_envs)}"})
        if request.method == "GET" and "/wait" in request.url.path:
            return httpx.Response(200, json={"ok": True})
        raise AssertionError(f"Unexpected request: {request.method} {request.url}")

    provider = FlyRuntimeProvider(client=httpx.AsyncClient(base_url="https://api.machines.dev", transport=httpx.MockTransport(handle)))
    host_id = str(uuid4())

    personal_ch = WorkbenchChannel(_personal_row(host_id=host_id, internet_access=True))
    await provider._create_machine(personal_ch, {"id": "vol-1", "region": "iad"})
    assert captured_envs[0]["PUPPYONE_TASK_INTERNET"] == "open"
    assert captured_envs[0]["PUPPYONE_PERSIST_HOME"] == "1"
    assert captured_envs[0]["PUPPYONE_WORKSPACE_MOUNT_MODE"] == "fly_host_export"

    # An external invited Agent VM inside the same Project 6pn app must NEVER get open internet.
    external_row = {
        **_personal_row(host_id=host_id, internet_access=True),
        "workbench_kind": "external_agent",
        "agent_registration_id": str(uuid4()),
    }
    external_ch = WorkbenchChannel(external_row)
    await provider._create_machine(external_ch, {"id": "vol-2", "region": "iad"})
    assert "PUPPYONE_TASK_INTERNET" not in captured_envs[1]


@pytest.mark.asyncio
async def test_personal_agent_service_strictly_blocks_cross_user_access():
    alice_row = _personal_row(user_id="user-alice", state="running")
    repo = SimpleNamespace(
        personal_agent_get=Mock(return_value=alice_row),
        personal_agent=Mock(return_value=alice_row),
    )
    svc = WorkbenchService(Mock(), Mock(), Mock(), repository=repo)
    svc.context = Mock(return_value=({}, SimpleNamespace(org_id="org-1")))

    # Bob (even if Project Admin) cannot read Alice's Personal Agent VM.
    with pytest.raises(WorkspaceError) as denied_status:
        svc.personal_agent_status("user-bob", "proj-1")
    assert denied_status.value.status_code == 403
    assert denied_status.value.detail["code"] == "personal_agent_ownership_mismatch"


@pytest.mark.asyncio
async def test_member_offboarding_revokes_all_personal_agent_nfs_tunnels():
    alice_vm = _personal_row(user_id="user-alice", state="running")
    repo = SimpleNamespace(
        personal_agents_for_member=Mock(return_value=[alice_vm]),
        personal_agents_for_org_member=Mock(return_value=[alice_vm]),
    )
    service_stub = SimpleNamespace(
        repository=repo,
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        channel_factory=Mock(),
        providers=Mock(),
        channels={},
        check=Mock(),
    )
    lifecycle = WorkbenchLifecycle(service_stub)
    lifecycle.revoke_host_export_agent = AsyncMock()

    assert await lifecycle.revoke_member_personal_agents("proj-1", "user-alice") == 1
    assert await lifecycle.revoke_org_member_personal_agents("org-1", "user-alice") == 1
    assert lifecycle.revoke_host_export_agent.await_count == 2

    # Dependency-inverted hook registry dispatches cleanly.
    seen = []

    async def fake_hook(project_id: str, user_id: str) -> None:
        seen.append((project_id, user_id))

    member_offboarding.register_project_member_removed_hook(fake_hook)
    try:
        await member_offboarding.notify_project_member_removed("proj-1", "user-alice")
        assert ("proj-1", "user-alice") in seen
    finally:
        member_offboarding._PROJECT_HOOKS.remove(fake_hook)


@pytest.mark.asyncio
async def test_personal_agent_router_endpoints_bind_caller_identity():
    from fastapi import Response

    from src.platform.agent_compute.router import (
        open_personal_agent,
        personal_agent_status,
    )

    alice = SimpleNamespace(user_id="user-alice")
    alice_row = _personal_row(user_id="user-alice", state="running")
    svc = SimpleNamespace(
        personal_agent_status=Mock(return_value=alice_row),
        open_personal_agent=AsyncMock(return_value=alice_row),
    )

    # 1. Zero-allocation status
    resp = Response()
    status_payload = personal_agent_status("proj-1", resp, user=alice, service=svc)
    assert resp.headers["Cache-Control"] == "no-store"
    assert status_payload["personal_agent"]["workbench_kind"] == "personal_agent"
    assert status_payload["personal_agent"]["collaboration_mode"] == "fly_host_export"
    assert status_payload["personal_agent"]["internet_access"] is True
    svc.personal_agent_status.assert_called_once_with("user-alice", "proj-1")

    # 2. Lazy open returns 200 when running
    open_resp = Response()
    opened = await open_personal_agent("proj-1", open_resp, user=alice, service=svc)
    assert open_resp.status_code == 200
    assert opened["personal_agent"]["state"] == "running"



@pytest.mark.asyncio
async def test_open_personal_agent_delegates_paused_upgrade_to_lifecycle_worker():
    """Paused Personal Agent VMs must never call `apply_profile` synchronously in
    the public API process (which may hold a read/SSH-only Fly token). Instead
    `open_personal_agent` enqueues `request_open` so `agent-worker` upgrades the
    compute in place while resuming under the exclusive operation lease."""
    old_vm = {
        **_personal_row(user_id="user-alice", state="paused"),
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    queued_vm = {**old_vm, "open_requested": True, "operation_phase": "queued"}
    host_vm = {"id": "wb-host", "state": "running", "open_requested": False}
    repo = SimpleNamespace(
        personal_agent=Mock(return_value=old_vm),
        get=Mock(return_value=host_vm),
    )
    svc = WorkbenchService(Mock(), Mock(), Mock(), repository=repo, authorization=Mock())
    svc.context = Mock(return_value=({"workbench": None, "facts": {}, "revision": {}}, object()))
    svc.lifecycle = SimpleNamespace(apply_profile=AsyncMock())
    svc.request_open = AsyncMock(return_value=queued_vm)

    result = await svc.open_personal_agent("user-alice", "proj-1")

    assert result["open_requested"] is True
    svc.lifecycle.apply_profile.assert_not_awaited()
    svc.request_open.assert_awaited_once_with("user-alice", "proj-1", old_vm)


@pytest.mark.asyncio
async def test_open_personal_agent_never_replaces_running_vm():
    """Opening an already-running Personal Agent VM must never delete or
    forcibly upgrade it in place even when the global image digest has changed."""
    running_vm = {
        **_personal_row(user_id="user-alice", state="running"),
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    host_vm = {"id": "wb-host", "state": "running", "open_requested": False}
    repo = SimpleNamespace(
        personal_agent=Mock(return_value=running_vm),
        get=Mock(return_value=host_vm),
    )
    svc = WorkbenchService(Mock(), Mock(), Mock(), repository=repo, authorization=Mock())
    svc.context = Mock(return_value=({"workbench": None, "facts": {}, "revision": {}}, object()))
    svc.lifecycle = SimpleNamespace(apply_profile=AsyncMock())
    svc.request_open = AsyncMock()

    first = await svc.open_personal_agent("user-alice", "proj-1")
    second = await svc.open_personal_agent("user-alice", "proj-1")

    assert first is running_vm
    assert second is running_vm
    svc.lifecycle.apply_profile.assert_not_awaited()
    svc.request_open.assert_not_awaited()


@pytest.mark.asyncio
async def test_apply_profile_remounts_host_export_on_running_personal_agent_vm(monkeypatch):
    from src.platform.workspace.lifecycle import WorkbenchLifecycle

    old_vm = {
        **_personal_row(user_id="user-alice", state="running"),
        "version": 3,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    replaced_vm = {
        **old_vm,
        "version": 4,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
        "resource": {"provider": "fly", "resource_id": "m-new", "image_id": "img@sha256:new", "volume_id": "vol-1"},
    }
    mount_receipt = {"host_workbench_id": "wb-host", "protocol": "nfs_ganesha", "fstype": "nfs4"}
    remounted_vm = {
        **replaced_vm,
        "version": 5,
        "resource": {**replaced_vm["resource"], "host_export": mount_receipt},
    }

    fake_provider = SimpleNamespace(
        name="fly",
        preflight=AsyncMock(),
        replace_compute=AsyncMock(),
        aclose=AsyncMock(),
    )
    fake_host_runtime = SimpleNamespace(
        replace_compute=AsyncMock(side_effect=lambda h: h.resource.update(resource_id="m-new")),
        aclose=AsyncMock(),
    )
    repo = SimpleNamespace(
        has_active_occupants=Mock(return_value=False),
        update_binding_and_resource=Mock(side_effect=[replaced_vm, remounted_vm]),
    )
    svc = SimpleNamespace(
        repository=repo,
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
        providers=Mock(return_value=fake_provider),
        channel_factory=Mock(side_effect=lambda r: SimpleNamespace(resource=dict(r["resource"]), runtime=fake_host_runtime)),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
    )
    lc = WorkbenchLifecycle(svc)
    lc._save_work = AsyncMock()
    lc.ensure_host_running = AsyncMock(return_value={"id": "wb-host", "state": "running"})
    lc.ensure_host_export_mounted = AsyncMock(return_value=mount_receipt)
    lc.ready = AsyncMock()

    monkeypatch.setattr(
        "src.platform.workspace.lifecycle.new_binding",
        lambda provider, row: {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
    )

    updated = await lc.apply_profile(old_vm, user="user-alice", refresh_artifact=True)

    assert updated["resource"]["host_export"] == mount_receipt
    lc._save_work.assert_not_awaited()
    fake_host_runtime.replace_compute.assert_awaited_once()
    lc.ensure_host_running.assert_awaited_once_with(replaced_vm)
    lc.ensure_host_export_mounted.assert_awaited_once_with(
        replaced_vm, host_row={"id": "wb-host", "state": "running"}
    )
    lc.ready.assert_awaited_once_with(remounted_vm)


@pytest.mark.asyncio
async def test_fly_ssh_open_retries_transient_boot_connection_errors_but_not_permission_error():
    from src.platform.sandbox.providers.fly.ssh import FlySSHConnections

    pool = FlySSHConnections(
        "pw-app",
        "tok",
        "flyctl",
        {},
        connect_retry_delays=(0.0, 0.0, 0.0),
    )
    resource = {"app": "pw-app", "workbench_id": str(uuid4()), "workbench_generation": str(uuid4())}
    address = "fdaa:0:1::2"

    attempts = {"count": 0}
    fake_proc = object()
    fake_ssh = SimpleNamespace(
        is_closed=lambda: False,
        create_process=AsyncMock(return_value=fake_proc),
        close=Mock(),
        wait_closed=AsyncMock(),
    )

    async def flaky_connect(entry, addr):
        attempts["count"] += 1
        if attempts["count"] < 3:
            raise ConnectionRefusedError("sshd booting")
        entry.ssh = fake_ssh

    pool._connect = flaky_connect
    lease = await pool.open(resource, address, "echo ok")
    assert lease.process is fake_proc
    assert attempts["count"] == 3
    lease.release()

    # PermissionError must fail immediately with zero retries.
    perm_attempts = {"count": 0}

    async def denied_connect(entry, addr):
        perm_attempts["count"] += 1
        raise PermissionError("bad cert")

    pool._connect = denied_connect
    with pytest.raises(PermissionError):
        await pool.open(resource, "fdaa:0:1::3", "echo ok")
    assert perm_attempts["count"] == 1

    # ExceptionGroup from TaskGroup wrapping transient proxy errors MUST retry,
    # while ExceptionGroup containing PermissionError MUST fail immediately.
    from src.platform.sandbox.errors import WorkerDisconnected

    eg_attempts = {"count": 0}

    async def taskgroup_flaky_connect(entry, addr):
        eg_attempts["count"] += 1
        if eg_attempts["count"] == 1:
            raise ExceptionGroup("proxy", [WorkerDisconnected("proxy starting")])
        entry.ssh = fake_ssh

    pool._connect = taskgroup_flaky_connect
    lease2 = await pool.open(resource, "fdaa:0:1::4", "echo ok")
    assert lease2.process is fake_proc
    assert eg_attempts["count"] == 2
    lease2.release()

    eg_perm_attempts = {"count": 0}

    async def taskgroup_denied_connect(entry, addr):
        eg_perm_attempts["count"] += 1
        raise ExceptionGroup("cred", [PermissionError("revoked")])

    pool._connect = taskgroup_denied_connect
    with pytest.raises(ExceptionGroup):
        await pool.open(resource, "fdaa:0:1::5", "echo ok")
    assert eg_perm_attempts["count"] == 1
    await pool.close()


@pytest.mark.asyncio
async def test_apply_profile_retries_transient_remount_errors_after_replace_compute(monkeypatch):
    from src.platform.workspace.lifecycle import WorkbenchLifecycle

    old_vm = {
        **_personal_row(user_id="user-alice", state="running"),
        "version": 3,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    replaced_vm = {
        **old_vm,
        "version": 4,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
        "resource": {"provider": "fly", "resource_id": "m-new", "image_id": "img@sha256:new", "volume_id": "vol-1"},
    }
    mount_receipt = {"host_workbench_id": "wb-host", "protocol": "nfs_ganesha", "fstype": "nfs4"}
    remounted_vm = {
        **replaced_vm,
        "version": 5,
        "resource": {**replaced_vm["resource"], "host_export": mount_receipt},
    }

    fake_provider = SimpleNamespace(name="fly", preflight=AsyncMock(), replace_compute=AsyncMock(), aclose=AsyncMock())
    fake_host_runtime = SimpleNamespace(
        replace_compute=AsyncMock(side_effect=lambda h: h.resource.update(resource_id="m-new")),
        aclose=AsyncMock(),
    )
    repo = SimpleNamespace(
        has_active_occupants=Mock(return_value=False),
        update_binding_and_resource=Mock(side_effect=[replaced_vm, remounted_vm]),
    )
    svc = SimpleNamespace(
        repository=repo,
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
        providers=Mock(return_value=fake_provider),
        channel_factory=Mock(side_effect=lambda r: SimpleNamespace(resource=dict(r["resource"]), runtime=fake_host_runtime)),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
    )
    lc = WorkbenchLifecycle(svc)
    lc._save_work = AsyncMock()
    lc.ensure_host_running = AsyncMock(return_value={"id": "wb-host", "state": "running"})
    lc.ensure_host_export_mounted = AsyncMock(
        side_effect=[ConnectionRefusedError("sshd booting"), mount_receipt]
    )
    lc.ready = AsyncMock()

    monkeypatch.setattr("src.platform.workspace.lifecycle.asyncio.sleep", AsyncMock())
    monkeypatch.setattr(
        "src.platform.workspace.lifecycle.new_binding",
        lambda provider, row: {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
    )

    updated = await lc.apply_profile(old_vm, user="user-alice", refresh_artifact=True)
    assert updated["resource"]["host_export"] == mount_receipt
    assert lc.ensure_host_export_mounted.await_count == 2
    lc.ready.assert_awaited_once_with(remounted_vm)


@pytest.mark.asyncio
async def test_apply_profile_preserves_workspace_unavailable_code_and_retryable(monkeypatch):
    from src.platform.sandbox.errors import WorkspaceUnavailable
    from src.platform.workspace.lifecycle import WorkbenchLifecycle

    old_vm = {
        **_personal_row(user_id="user-alice", state="running"),
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    monkeypatch.setattr(
        "src.platform.workspace.lifecycle.new_binding",
        lambda _p, _r: {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
    )
    fake_provider = SimpleNamespace(name="fly", preflight=AsyncMock(), replace_compute=AsyncMock(), aclose=AsyncMock())
    fake_host_runtime = SimpleNamespace(
        replace_compute=AsyncMock(side_effect=WorkspaceUnavailable("workbench_provider_authentication", retryable=False)),
        aclose=AsyncMock(),
    )
    svc = SimpleNamespace(
        repository=SimpleNamespace(has_active_occupants=Mock(return_value=False)),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        channel_factory=lambda row: SimpleNamespace(resource=dict(row["resource"]), runtime=fake_host_runtime),
        providers=lambda _name=None: fake_provider,
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
        context=Mock(),
    )
    lc = WorkbenchLifecycle(svc)
    with pytest.raises(WorkspaceError) as exc:
        await lc.apply_profile(old_vm, user="user-alice", refresh_artifact=True)
    assert exc.value.status_code == 503
    assert exc.value.detail == {
        "code": "workbench_provider_authentication",
        "stage": "replace_compute",
        "retryable": False,
    }


@pytest.mark.asyncio
async def test_lifecycle_resume_never_replaces_existing_personal_agent_vm(monkeypatch):
    from src.platform.workspace.lifecycle import WorkbenchLifecycle

    old_vm = {
        **_personal_row(user_id="user-alice", state="resuming"),
        "version": 17,
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:old"},
        "resource": {"provider": "fly", "resource_id": "m-old", "image_id": "img@sha256:old", "volume_id": "vol-1"},
    }
    monkeypatch.setattr(
        "src.platform.workspace.lifecycle.new_binding",
        lambda _p, _r: {"provider": "fly", "profile": "personal_agent", "artifact": "img@sha256:new"},
    )

    existing_runtime = SimpleNamespace(name="fly", replace_compute=AsyncMock(), resume=AsyncMock())
    host = SimpleNamespace(
        runtime=existing_runtime,
        resource=dict(old_vm["resource"]),
        artifact="img@sha256:old",
        image="img@sha256:old",
        connection=object(),
        attached=False,
    )
    svc = SimpleNamespace(
        repository=SimpleNamespace(update_binding_and_resource=Mock()),
        transport=Mock(),
        filesystem=Mock(),
        billing=Mock(),
        channel_factory=Mock(),
        providers=Mock(),
        channels=SimpleNamespace(invalidate=AsyncMock()),
        check=AsyncMock(),
        context=Mock(),
    )
    lc = WorkbenchLifecycle(svc)
    resumed = await lc._resume_or_upgrade(old_vm, host)

    assert resumed is old_vm
    existing_runtime.resume.assert_awaited_once_with(host)
    existing_runtime.replace_compute.assert_not_awaited()
    svc.channel_factory.assert_not_called()
    svc.repository.update_binding_and_resource.assert_not_called()
    assert host.resource["resource_id"] == "m-old"
    assert host.artifact == "img@sha256:old"


@pytest.mark.asyncio
async def test_fly_replace_compute_adopts_orphaned_target_replacement_machine(monkeypatch):
    from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider

    provider = FlyRuntimeProvider()
    target_image = "registry.fly.io/app@sha256:" + "a" * 64
    meta = {
        "workbench_id": "wb-1",
        "workbench_generation": "gen-1",
        "project_id": "proj-1",
    }
    calls = []

    async def fake_request(resource, method, suffix, **kwargs):
        calls.append((method, suffix))
        if method == "GET" and suffix == "":
            return {"name": resource["app"], "status": "deployed"}
        if method == "DELETE" and suffix == "/machines/m-old":
            return None
        if method == "GET" and suffix == "/volumes/vol-1":
            return {"id": "vol-1", "region": "sin", "state": "created", "attached_machine_id": "m-adopted"}
        if method == "GET" and suffix == "/machines/m-adopted":
            return {
                "id": "m-adopted",
                "state": "started",
                "config": {"image": target_image, "metadata": meta},
            }
        if method == "GET" and suffix == "/machines/m-adopted/wait":
            return {"ok": True}
        raise AssertionError(f"Unexpected call: {method} {suffix}")

    monkeypatch.setattr(provider, "_request", fake_request)
    host = SimpleNamespace(
        artifact=target_image,
        resource={
            "app": "pw-app",
            "resource_id": "m-old",
            "volume_id": "vol-1",
            **meta,
        },
        attached=False,
    )

    await provider.replace_compute(host)

    assert host.resource["resource_id"] == "m-adopted"
    assert host.resource["image_id"] == target_image
    assert host.attached is True
    assert ("GET", "/machines/m-adopted/wait") in calls


@pytest.mark.asyncio
async def test_fly_replace_compute_refuses_to_delete_machine_on_suspended_app(monkeypatch):
    from src.platform.sandbox.errors import WorkspaceUnavailable
    from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider

    provider = FlyRuntimeProvider()
    calls = []

    async def fake_request(resource, method, suffix, **kwargs):
        calls.append((method, suffix))
        if method == "GET" and suffix == "":
            return {"name": resource["app"], "status": "suspended"}
        raise AssertionError(f"Must not mutate suspended app: {method} {suffix}")

    monkeypatch.setattr(provider, "_request", fake_request)
    host = SimpleNamespace(
        artifact="registry.fly.io/app@sha256:" + "b" * 64,
        resource={"app": "pw-suspended", "resource_id": "m-old", "volume_id": "vol-1"},
        attached=False,
    )
    with pytest.raises(WorkspaceUnavailable) as exc:
        await provider.replace_compute(host)
    assert exc.value.code == "workbench_provider_app_suspended"
    assert calls == [("GET", "")]
