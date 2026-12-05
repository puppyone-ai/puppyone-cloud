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

    row = _personal_row()
    binding = new_binding(provider, row)
    assert binding == {"provider": "fly", "profile": "personal_agent", "artifact": "base-image"}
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
async def test_personal_agent_service_strictly_blocks_cross_user_access_and_routes_control(
    monkeypatch,
):
    alice_row = _personal_row(user_id="user-alice", state="running")
    repo = SimpleNamespace(
        personal_agent_get=Mock(return_value=alice_row),
        personal_agent=Mock(return_value=alice_row),
    )
    svc = WorkbenchService(Mock(), Mock(), Mock(), repository=repo)
    svc.context = Mock(return_value=({}, SimpleNamespace(org_id="org-1")))

    # Bob (even if Project Admin) cannot read or invoke Alice's Personal Agent VM.
    with pytest.raises(WorkspaceError) as denied_status:
        svc.personal_agent_status("user-bob", "proj-1")
    assert denied_status.value.status_code == 403
    assert denied_status.value.detail["code"] == "personal_agent_ownership_mismatch"

    with pytest.raises(WorkspaceError) as denied_control:
        await svc.personal_agent_control("user-bob", "proj-1", "agent-discover")
    assert denied_control.value.status_code == 403

    # Alice can discover agents on her own running Personal Agent VM.
    fake_channel = SimpleNamespace(
        connect=AsyncMock(),
        control=AsyncMock(
            side_effect=[
                {"workbench_lifecycle": 1, "agent_host": 1},
                {"agents": [{"id": "claude", "installed": True, "auth_state": "logged_in"}]},
            ]
        ),
        close=AsyncMock(),
    )
    monkeypatch.setattr(
        "src.platform.workspace.service.WorkbenchChannel",
        lambda row, purpose="lifecycle": fake_channel,
    )
    discovered = await svc.personal_agent_control("user-alice", "proj-1", "agent-discover")
    assert discovered["agents"][0]["id"] == "claude"
    fake_channel.close.assert_awaited_once()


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
    from src.platform.access.adapters.api.workbench_router import (
        PersonalAgentAuthCallbackRequest,
        PersonalAgentRunRequest,
        complete_personal_agent_auth,
        discover_personal_agents,
        open_personal_agent,
        personal_agent_status,
        run_personal_agent_turn,
        start_personal_agent_auth,
        stop_personal_agent_run,
    )

    alice = SimpleNamespace(user_id="user-alice")
    alice_row = _personal_row(user_id="user-alice", state="running")
    svc = SimpleNamespace(
        personal_agent_status=Mock(return_value=alice_row),
        open_personal_agent=AsyncMock(return_value=alice_row),
        personal_agent_control=AsyncMock(
            side_effect=[
                {"agents": [{"id": "claude", "installed": True, "auth_state": "logged_out"}]},
                {
                    "session_id": "auth-1",
                    "auth_url": "https://claude.ai/oauth/authorize?state=xyz",
                    "callback_port": 54545,
                    "callback_mode": "loopback_relay",
                },
                {"auth_state": "logged_in", "agent_id": "claude"},
                {"run_id": "run-1", "status": "completed", "output": "done"},
                {"run_id": "run-1", "stopped": True},
            ]
        ),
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

    # 3. Discover, OAuth start, OAuth callback, Run, Stop all route to caller's VM
    agents = await discover_personal_agents("proj-1", Response(), user=alice, service=svc)
    assert agents["agents"][0]["id"] == "claude"

    auth_start = await start_personal_agent_auth("proj-1", "claude", Response(), user=alice, service=svc)
    assert auth_start["callback_port"] == 54545

    auth_done = await complete_personal_agent_auth(
        "proj-1",
        "claude",
        PersonalAgentAuthCallbackRequest(
            session_id="auth-1",
            callback_url="http://localhost:54545/callback?code=abc&state=xyz",
        ),
        Response(),
        user=alice,
        service=svc,
    )
    assert auth_done["auth_state"] == "logged_in"

    run_res = await run_personal_agent_turn(
        "proj-1",
        PersonalAgentRunRequest(
            agent_id="claude",
            prompt="Refactor auth middleware",
            model="claude-sonnet-4-6",
            session_id="shared-thread-42",
        ),
        user=alice,
        service=svc,
    )
    assert run_res["sender_user_id"] == "user-alice"
    assert run_res["status"] == "completed"

    stop_res = await stop_personal_agent_run("proj-1", "run-1", user=alice, service=svc)
    assert stop_res["stopped"] is True


@pytest.mark.asyncio
async def test_personal_agent_control_refreshes_activity_and_maps_runtime_errors_to_502(monkeypatch):
    alice_vm = _personal_row(user_id="user-alice", state="running")
    revision = {"project": "proj-1", "version": 7}
    repo = SimpleNamespace(
        personal_agent_get=Mock(return_value=alice_vm),
        activity=Mock(return_value=alice_vm),
    )
    svc = WorkbenchService(
        Mock(),
        Mock(),
        Mock(),
        repository=repo,
        authorization=Mock(),
    )
    svc.context = Mock(return_value=({"workbench": None, "facts": {}, "revision": revision}, object()))

    fake_channel = SimpleNamespace(
        connect=AsyncMock(),
        control=AsyncMock(
            side_effect=[
                {"workbench_lifecycle": 1, "agent_host": 1},
                RuntimeError("Failed to install @openai/codex: EACCES"),
            ]
        ),
        close=AsyncMock(),
    )
    monkeypatch.setattr(
        "src.platform.workspace.service.WorkbenchChannel",
        lambda row, purpose="lifecycle": fake_channel,
    )

    with pytest.raises(WorkspaceError) as exc_info:
        await svc.personal_agent_control(
            "user-alice",
            "proj-1",
            "agent-install",
            {"agent_id": "codex"},
            timeout_seconds=360.0,
        )

    assert exc_info.value.status_code == 502
    assert exc_info.value.detail["code"] == "personal_agent_control_failed"
    assert "EACCES" in exc_info.value.detail["message"]
    repo.activity.assert_called_once_with(
        alice_vm, revision, write=False, user="user-alice"
    )
    fake_channel.control.assert_any_await(
        "agent-install", {"agent_id": "codex"}, timeout=360.0
    )
    fake_channel.close.assert_awaited_once()
