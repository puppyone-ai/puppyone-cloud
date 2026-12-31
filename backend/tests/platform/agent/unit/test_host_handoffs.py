"""A project handoff shares only approved text and never resumes the author's session."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Response
from pydantic import ValidationError

from src.platform.agent import web_host_router as web
from src.platform.auth.models import CurrentUser


@pytest.mark.asyncio
async def test_fork_opens_only_recipient_target_and_refuses_stale_review(monkeypatch):
    recipient = CurrentUser(user_id=str(uuid4()), role="authenticated")
    repo = Mock()
    repo.command.return_value = {"summary": "approved"}
    runner = SimpleNamespace(
        get_host_repository=lambda: repo,
        _resolve_target=AsyncMock(return_value=("recipient", 1)),
        submit_to_host=AsyncMock(return_value={}),
    )
    body = web.HostHandoffFork(request_id=uuid4(), reviewed_summary="approved", prompt="continue")
    handoff = uuid4()
    response = Response()
    monkeypatch.setattr(web, "durable_run_to_web_run", lambda run, **kwargs: run)
    args = ("project", handoff, body, response, recipient, Mock(), runner)
    await web.fork_host_handoff(*args)
    assert response.headers["cache-control"] == "no-store"
    repo.command.assert_called_once_with(
        "host_chat_handoff",
        p_actor=recipient.user_id,
        p_project="project",
        p_action="read",
        p_id=str(handoff),
    )
    runner._resolve_target.assert_awaited_once_with(recipient.user_id, "project", wake=True)
    turn = runner.submit_to_host.await_args
    assert turn.args[0] == "recipient"
    assert turn.kwargs["session_id"] is None and turn.kwargs["attachments"] == []
    assert "approved" in turn.kwargs["prompt"] and "continue" in turn.kwargs["prompt"]
    for value, code in [({"summary": "modified"}, 409), (None, 404)]:
        repo.command.return_value = value
        with pytest.raises(HTTPException) as exc:
            await web.fork_host_handoff(*args)
        assert exc.value.status_code == code
    assert runner._resolve_target.await_count == 1


def test_handoff_cannot_accept_authority_or_source_session():
    with pytest.raises(ValidationError):
        web.HostHandoffFork(
            request_id=uuid4(), reviewed_summary="shared", prompt="go", session_id="original"
        )
    with pytest.raises(ValidationError):
        web.HostHandoffPublish(summary="shared", through_sequence=1, device_id="foreign")
