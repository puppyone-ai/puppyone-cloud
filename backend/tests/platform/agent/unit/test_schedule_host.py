"""Scheduled Agent tasks execute through the cloud computer's PuppyOne Host (step 15b)."""

from __future__ import annotations

from unittest.mock import MagicMock

from fastapi import HTTPException

from src.platform.agent import schedule
from src.platform.agent.host_runner import HostTurnRequest


def _surface(*, status: str = "active", task: str = "Summarize daily logs") -> dict:
    return {
        "id": "agent-1",
        "project_id": "proj-1",
        "status": status,
        "created_by": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "config": {"type": "schedule", "task_content": task},
        "project": {"created_by": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"},
    }


def _patch_schedule_deps(monkeypatch, *, surface: dict | None, authorized: bool, runner):
    fake_supabase = MagicMock()
    monkeypatch.setattr("src.infra.supabase.client.SupabaseClient", lambda: fake_supabase)
    fake_repo = MagicMock()
    fake_repo.get_agent_with_project.return_value = surface
    monkeypatch.setattr(schedule, "AccessSurfaceRepository", lambda _client=None: fake_repo)
    fake_authz = MagicMock()
    fake_authz.allows.return_value = authorized
    monkeypatch.setattr(
        "src.platform.authorization.factory.build_authorization_service", lambda: fake_authz
    )
    monkeypatch.setattr("src.platform.agent.host_runner.get_host_agent_runner", lambda: runner)


async def test_scheduled_task_submits_turn_to_cloud_computer_host(monkeypatch):
    seen = []

    class FakeRunner:
        async def submit_async(self, user_id, request, *, interactive=True):
            seen.append((user_id, request, interactive))
            return {"id": "host-run-1", "session_id": "host-sess-1", "state": "queued"}

    _patch_schedule_deps(monkeypatch, surface=_surface(), authorized=True, runner=FakeRunner())
    result = await schedule.execute_agent_task("agent-1")

    assert result == {
        "status": "accepted",
        "run_id": "host-run-1",
        "session_id": "host-sess-1",
    }
    assert len(seen) == 1
    user_id, req, interactive = seen[0]
    assert user_id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    assert isinstance(req, HostTurnRequest)
    assert req.project_id == "proj-1"
    assert req.agent_id == "agent-1"
    assert req.prompt == "Summarize daily logs"
    # Step 17b: scheduled tasks MUST wake a sleeping cloud computer.
    assert interactive is True


async def test_scheduled_task_handles_legacy_cloud_computer_without_host(monkeypatch):
    class LegacyRunner:
        async def submit_async(self, user_id, request, *, interactive=True):
            raise HTTPException(409, {"code": "cloud_computer_no_host"})

    _patch_schedule_deps(monkeypatch, surface=_surface(), authorized=True, runner=LegacyRunner())
    result = await schedule.execute_agent_task("agent-1")
    assert result == {"status": "failed", "error": "cloud_computer_no_host"}


async def test_scheduled_task_respects_paused_and_unauthorized(monkeypatch):
    runner = MagicMock()
    _patch_schedule_deps(
        monkeypatch, surface=_surface(status="paused"), authorized=True, runner=runner
    )
    assert await schedule.execute_agent_task("agent-1") == {
        "status": "skipped",
        "reason": "agent_paused",
    }
    runner.submit_async.assert_not_called()

    _patch_schedule_deps(monkeypatch, surface=_surface(), authorized=False, runner=runner)
    assert await schedule.execute_agent_task("agent-1") == {
        "status": "failed",
        "error": "principal_invalid",
    }
    runner.submit_async.assert_not_called()


async def test_scheduled_task_wakes_sleeping_cloud_computer_and_waits_for_host(monkeypatch):
    """Sleeping computer starts paused without tunnel; schedule wakes it, waits for Host, completes turn."""
    import asyncio
    from tests.platform.hosts.unit.test_agent_client import DEVICE, OWNER, _attach_fake_host
    from src.platform.agent.host_runner import HostAgentRunner

    gateway, authority, repo, _state, _target, sock = _attach_fake_host()
    saved_conn = gateway.connections.pop(DEVICE)
    calls = {"resolver": 0, "wake_flags": []}

    async def machine_resolver(owner: str, project_id: str, wake: bool):
        calls["resolver"] += 1
        calls["wake_flags"].append(wake)
        if calls["resolver"] == 1:
            return {"state": "paused", "host_device_id": None}
        if calls["resolver"] == 2:
            return {"state": "resuming", "host_device_id": None}
        return {"state": "running", "host_device_id": str(DEVICE)}

    async def bring_tunnel_online():
        await asyncio.sleep(0.1)
        gateway.connections[DEVICE] = saved_conn

    runner = HostAgentRunner(
        machine_resolver=machine_resolver,
        host_repository=repo,
        gateway=gateway,
        authority=authority,
        host_wait_seconds=2.0,
        poll_initial=0.02,
        poll_max=0.05,
    )
    surface = _surface()
    surface["created_by"] = OWNER
    surface["project"]["created_by"] = OWNER
    _patch_schedule_deps(monkeypatch, surface=surface, authorized=True, runner=runner)

    try:
        waker = asyncio.create_task(bring_tunnel_online())
        result = await schedule.execute_agent_task("agent-1")
        await waker
        assert result["status"] == "accepted"
        assert result["run_id"] == "run-1"
        assert result["session_id"] == "sess-1"
        assert calls["resolver"] >= 3
        assert all(calls["wake_flags"])
    finally:
        await sock.close()
