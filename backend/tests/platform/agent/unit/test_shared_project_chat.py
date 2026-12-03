"""Unit and contract tests for project-shared team group chat."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from src.platform.agent.runtime.control.models import (
    SubmitRun,
    UpdateSessionVisibility,
    public_run,
)
from src.platform.agent.runtime.control.runner import model_prompt
from src.platform.agent.service import AgentService, submission_digest
from src.shared_types.grants import ProjectAction

ROOT = Path(__file__).resolve().parents[5]
MIGRATION = ROOT / "supabase/migrations/20261202010000_expand_shared_project_chat.sql"
TASK_MIGRATION = ROOT / "supabase/migrations/20261204010000_expand_shared_task_visibility_takeover.sql"


def _sample_run(**overrides):
    base = {
        "id": str(uuid4()),
        "project_id": "proj-1",
        "agent_id": "agent-1",
        "session_id": str(uuid4()),
        "user_id": str(uuid4()),
        "request_id": str(uuid4()),
        "prompt": "Check the deployment status",
        "state": "queued",
        "execution_id": None,
        "sequence": 1,
        "stop_requested": False,
        "snapshot": {},
        "publication": None,
        "created_at": "2026-12-02T05:00:00Z",
        "updated_at": "2026-12-02T05:00:00Z",
        "deadline": "2026-12-02T05:10:00Z",
    }
    base.update(overrides)
    return base


def test_submit_run_visibility_validation_and_legacy_digest_preservation():
    req_id = uuid4()
    legacy = SubmitRun(project_id="proj-1", request_id=req_id, prompt="hello")
    explicit_none = SubmitRun(
        project_id="proj-1", request_id=req_id, prompt="hello", session_visibility=None
    )
    shared = SubmitRun(
        project_id="proj-1", request_id=req_id, prompt="hello", session_visibility="project"
    )
    private = SubmitRun(
        project_id="proj-1", request_id=req_id, prompt="hello", session_visibility="private"
    )

    assert submission_digest(legacy) == submission_digest(explicit_none)
    assert submission_digest(shared) != submission_digest(legacy)
    assert submission_digest(shared) != submission_digest(private)

    with pytest.raises(ValidationError):
        SubmitRun(
            project_id="proj-1",
            request_id=req_id,
            prompt="hello",
            session_visibility="public",  # type: ignore[arg-type]
        )


def test_public_run_preserves_sender_and_visibility_metadata():
    run = _sample_run(
        sender_name="Alice",
        sender_avatar_url="https://example.com/a.png",
        session_visibility="project",
        workbench_id=str(uuid4()),
    )
    out = public_run(run)
    assert out["user_id"] == run["user_id"]
    assert out["sender_name"] == "Alice"
    assert out["sender_avatar_url"] == "https://example.com/a.png"
    assert out["session_visibility"] == "project"
    assert out["prompt"] == "Check the deployment status"

    # Legacy runs without optional sender metadata serialize cleanly.
    minimal = _sample_run()
    minimal.pop("user_id")
    out_minimal = public_run(minimal)
    assert "sender_name" not in out_minimal
    assert "session_visibility" not in out_minimal


def test_model_prompt_attributes_speaker_only_for_project_shared_sessions():
    private_run = _sample_run(
        prompt="Summarize Q4 metrics",
        sender_name="Alice",
        session_visibility="private",
    )
    assert model_prompt(private_run) == "Summarize Q4 metrics"

    shared_run = _sample_run(
        prompt="Summarize Q4 metrics",
        sender_name="Alice [Ops]\nAdmin",
        session_visibility="project",
    )
    formatted = model_prompt(shared_run)
    assert formatted == "[Alice (Ops) Admin]\nSummarize Q4 metrics"
    # Stored user prompt is never mutated.
    assert shared_run["prompt"] == "Summarize Q4 metrics"

    no_name_shared = _sample_run(prompt="Hello", sender_name="", session_visibility="project")
    assert model_prompt(no_name_shared) == "Hello"


def test_agent_service_submit_forwards_session_visibility_and_enforces_command_authz(monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", True)
    repo = Mock()
    admission = Mock()
    admission.load.return_value = SimpleNamespace(
        agent_id="agent-1",
        receipt=None,
        policy={"model": "gpt-5", "revision": {"v": 1}},
    )
    created = _sample_run(sender_name="Bob", session_visibility="project")
    repo.submit_run.return_value = created

    service = AgentService(repo, admission=admission)
    req = SubmitRun(
        project_id="proj-1",
        request_id=uuid4(),
        prompt="Team standup summary",
        session_visibility="project",
    )
    result = service.submit("user-bob", req)
    assert result["session_visibility"] == "project"
    assert result["sender_name"] == "Bob"
    submitted_policy = repo.submit_run.call_args.kwargs["policy"]
    assert submitted_policy["session_visibility"] == "project"

    # Teammate stop/takeover command enforces ProjectAction.AGENT_RUN (blocks viewer).
    active = _sample_run(state="running", sender_name="Alice", session_visibility="project")
    repo.load_run_view.return_value = {
        "run": active,
        "facts": {"role": "editor"},
        "surface": {"id": "agent-1", "project_id": "proj-1", "config": {"visibility": "org"}},
        "revision": {"v": 1},
        "tools": [],
        "events": [],
    }
    stopped = {**active, "stop_requested": True}
    repo.command_run.return_value = stopped

    out = service.command("user-bob", active["id"], "stop")
    assert out["stop_requested"] is True
    admission.authorization.authorize_facts.assert_called_with(
        {"role": "editor"}, "proj-1", "user-bob", ProjectAction.AGENT_RUN
    )

    admission.authorization.authorize_facts.side_effect = HTTPException(403, "Forbidden")
    with pytest.raises(HTTPException) as exc:
        service.command("user-viewer", active["id"], "stop")
    assert exc.value.status_code == 403


def test_shared_project_chat_migration_enforces_additive_and_security_invariants():
    sql = MIGRATION.read_text(encoding="utf-8")
    assert "ADD COLUMN visibility text NOT NULL DEFAULT 'private'" in sql
    assert "CHECK (visibility IN ('private', 'project'))" in sql
    assert "CREATE FUNCTION public._chat_session_user_admitted(" in sql
    assert "r.effective_role IN ('admin', 'editor')" in sql
    assert "CREATE FUNCTION public._agent_run_enrich(" in sql
    assert "p_policy - 'session_visibility'" in sql
    assert "REVOKE ALL ON FUNCTION public._chat_session_user_admitted" in sql
    assert "REVOKE ALL ON FUNCTION public._agent_run_enrich" in sql
    assert "GRANT EXECUTE ON FUNCTION %s TO service_role" in sql
    assert "NOTIFY pgrst, 'reload schema';" in sql


def test_public_run_preserves_session_owner_fields():
    run = _sample_run(
        sender_name="Alice",
        session_visibility="project",
        session_owner_user_id="user-bob",
        session_owner_name="Bob",
    )
    out = public_run(run)
    assert out["session_owner_user_id"] == "user-bob"
    assert out["session_owner_name"] == "Bob"


def test_update_session_visibility_and_takeover_service_authz():
    with pytest.raises(ValidationError):
        UpdateSessionVisibility(visibility="public")  # type: ignore[arg-type]
    assert UpdateSessionVisibility(visibility="private").visibility == "private"
    assert UpdateSessionVisibility(visibility="project").visibility == "project"

    repo = Mock()
    admission = Mock()
    session_row = {
        "id": "sess-1",
        "agent_id": "agent-1",
        "title": "Fix callback 401",
        "mode": "cloud_pi",
        "visibility": "private",
        "owner_user_id": "user-alice",
        "owner_name": "Alice",
        "updated_at": "2026-12-04T01:00:00Z",
    }
    repo.update_session_visibility.return_value = {
        "facts": {"role": "editor"},
        "surface": {"id": "agent-1", "project_id": "proj-1", "config": {"visibility": "org"}},
        "session": session_row,
    }
    service = AgentService(repo, admission=admission)
    out = service.update_session_visibility("user-alice", "sess-1", "private")
    assert out["visibility"] == "private"
    admission.authorization.authorize_facts.assert_called_with(
        {"role": "editor"}, "proj-1", "user-alice", ProjectAction.AGENT_RUN
    )
    admission.visible.assert_called_once()

    taken = {**session_row, "visibility": "project", "owner_user_id": "user-bob", "owner_name": "Bob"}
    repo.takeover_session.return_value = {
        "facts": {"role": "editor"},
        "surface": {"id": "agent-1", "project_id": "proj-1", "config": {"visibility": "org"}},
        "previous_owner_user_id": "user-alice",
        "previous_owner_name": "Alice",
        "session": taken,
    }
    res = service.takeover_session("user-bob", "sess-1")
    assert res["owner_user_id"] == "user-bob"
    assert res["owner_name"] == "Bob"

    repo.takeover_session.return_value = None
    with pytest.raises(HTTPException) as exc:
        service.takeover_session("user-bob", "missing")
    assert exc.value.status_code == 404


def test_task_visibility_takeover_migration_enforces_owner_and_security_invariants():
    sql = TASK_MIGRATION.read_text(encoding="utf-8")
    assert "CREATE OR REPLACE FUNCTION public._agent_run_enrich(" in sql
    assert "'session_owner_user_id'" in sql
    assert "'session_owner_name'" in sql
    assert "CREATE OR REPLACE FUNCTION public.agent_run_session_visibility(" in sql
    assert "agent_session_not_owner" in sql
    assert "CREATE OR REPLACE FUNCTION public.agent_run_session_takeover(" in sql
    assert "SET user_id = p_user" in sql
    assert "REVOKE ALL ON FUNCTION public._agent_run_enrich" in sql
    assert "GRANT EXECUTE ON FUNCTION %s TO service_role" in sql
    assert "NOTIFY pgrst, 'reload schema';" in sql


def test_grant_service_role_helpers_migration_allows_invoker_rpcs():
    grant_migration = (
        TASK_MIGRATION.parent
        / "20261204020000_grant_service_role_shared_chat_helpers.sql"
    )
    sql = grant_migration.read_text(encoding="utf-8")
    assert (
        "GRANT EXECUTE ON FUNCTION public._chat_session_user_admitted("
        "public.chat_sessions, uuid, text, boolean)\n    TO service_role;"
        in sql
    )
    assert (
        "GRANT EXECUTE ON FUNCTION public._agent_run_enrich(public.agent_runs)\n    TO service_role;"
        in sql
    )
    assert "FROM PUBLIC, anon, authenticated;" in sql
    assert "FROM PUBLIC, anon, authenticated, service_role" not in sql
    assert "NOTIFY pgrst, 'reload schema';" in sql


def test_command_alias_fix_migration_avoids_plpgsql_variable_collision():
    fix_migration = (
        TASK_MIGRATION.parent
        / "20261204030000_fix_agent_run_command_alias_ambiguity.sql"
    )
    sql = fix_migration.read_text(encoding="utf-8")
    assert "CREATE OR REPLACE FUNCTION public.agent_run_command(" in sql
    assert "CREATE OR REPLACE FUNCTION public.agent_run_command_context(" in sql
    assert "FROM public.agent_runs ar" in sql
    assert "FOR UPDATE OF ar;" in sql
    assert "FROM public.agent_runs r" not in sql
    assert "GRANT EXECUTE ON FUNCTION public.agent_run_command(" in sql
    assert "GRANT EXECUTE ON FUNCTION public.agent_run_command_context(" in sql
    assert "NOTIFY pgrst, 'reload schema';" in sql
