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
    assert interactive is False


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
