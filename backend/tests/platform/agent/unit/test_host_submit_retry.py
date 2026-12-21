"""A turn sent while the Host's Agent engine is still starting is sent again.

A cloud computer's Host connects seconds after it enrolls, while its built-in
Agent engine may still be starting. The Host then answers ``submit`` with a
retryable ``unavailable`` and starts no run, so the runner sends the same
request again within the turn's wait budget. Any other Host error is answered
at once, and every Host error is logged with its code and message.
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from src.platform.agent import host_runner
from src.platform.agent.host_runner import HostAgentRunner, HostTurnRequest
from src.platform.hosts.agent_client import HostAgentError

RUN = {
    "id": "run-1",
    "sessionId": "session-1",
    "state": "running",
    "sequence": 1,
}


class _Client:
    def __init__(self, replies: list):
        self.replies = replies
        self.requests: list[str] = []

    async def submit(self, *, request_id: str, **_turn):
        self.requests.append(request_id)
        reply = self.replies[min(len(self.requests), len(self.replies)) - 1]
        if isinstance(reply, Exception):
            raise reply
        return reply


def _runner(monkeypatch, client: _Client, *, remaining: float = 30.0) -> HostAgentRunner:
    runner = HostAgentRunner(host_wait_seconds=remaining)

    async def resolve(_owner, _project, *, wake, wait_seconds=None):
        return SimpleNamespace(device_id=uuid4()), remaining

    @asynccontextmanager
    async def connect(_target, *, wait_seconds=0.0):
        yield client

    monkeypatch.setattr(runner, "_resolve_target", resolve)
    monkeypatch.setattr(runner, "_connect", connect)
    monkeypatch.setattr(host_runner, "SUBMIT_RETRY_INITIAL", 0.01)
    monkeypatch.setattr(host_runner, "SUBMIT_RETRY_MAX", 0.02)
    return runner


def _turn() -> HostTurnRequest:
    return HostTurnRequest(request_id=uuid4(), project_id="proj-1", prompt="hello")


def _not_ready() -> HostAgentError:
    return HostAgentError("unavailable", "Agent engine is starting", retryable=True)


async def test_a_turn_the_engine_was_not_ready_for_is_sent_again(monkeypatch):
    client = _Client([_not_ready(), _not_ready(), RUN])
    runner = _runner(monkeypatch, client)
    turn = _turn()

    snap = await runner.submit_async("owner-1", turn)

    assert snap["id"] == "run-1"
    assert client.requests == [str(turn.request_id)] * 3


async def test_an_engine_that_never_gets_ready_answers_503_within_the_budget(monkeypatch, caplog):
    client = _Client([_not_ready()])
    runner = _runner(monkeypatch, client, remaining=0.05)

    with (
        caplog.at_level(logging.WARNING, logger=host_runner.__name__),
        pytest.raises(HTTPException) as raised,
    ):
        await runner.submit_async("owner-1", _turn())

    assert raised.value.status_code == 503
    assert raised.value.detail["code"] == "unavailable"
    assert 1 < len(client.requests) < 10
    logged = [
        r.getMessage() for r in caplog.records if r.getMessage().startswith("Host Agent error")
    ]
    assert logged == [
        "Host Agent error unavailable (retryable=True) -> HTTP 503: Agent engine is starting"
    ]


@pytest.mark.parametrize(
    "error",
    [
        HostAgentError("unavailable", "Agent engine failed", retryable=False),
        HostAgentError("outcome_unknown", "Turn outcome unknown", retryable=True),
        HostAgentError("invalid_input", "Bad turn"),
    ],
    ids=["not-retryable", "outcome-unknown", "invalid-input"],
)
async def test_other_host_errors_are_answered_at_once(monkeypatch, error):
    client = _Client([error])
    runner = _runner(monkeypatch, client)

    with pytest.raises(HTTPException) as raised:
        await runner.submit_async("owner-1", _turn())

    assert raised.value.detail["code"] == error.code
    assert len(client.requests) == 1


async def test_engine_timeout_reports_which_stage_is_blocked(monkeypatch):
    runner = _runner(monkeypatch, _Client([_not_ready()]), remaining=0)
    with pytest.raises(HTTPException) as raised:
        await runner.submit_async("owner-1", _turn())
    assert raised.value.detail["stage"] == "engine"


@pytest.mark.parametrize("receipt", [RUN, None])
async def test_lost_reply_reconciles_once_by_id_without_resubmitting(monkeypatch, receipt):
    from unittest.mock import AsyncMock

    client = _Client([HostAgentError("Disconnected", "lost reply", retryable=True)])
    client.receipt = AsyncMock(return_value=receipt)
    runner = _runner(monkeypatch, client)
    turn = _turn()
    if receipt:
        assert (await runner.submit_async("owner", turn))["id"] == RUN["id"]
    else:
        with pytest.raises(HTTPException) as raised:
            await runner.submit_async("owner", turn)
        assert raised.value.detail["code"] == "outcome_unknown"
    client.receipt.assert_awaited_once_with(str(turn.request_id))
    assert client.requests == [str(turn.request_id)]


def test_replay_never_duplicates_output_or_undoes_a_confirmed_terminal():
    run = dict(RUN, assistantText="Hello")
    events = [
        {"seq": 1, "kind": {"type": "text_delta", "delta": "Hello"}},
        {"seq": 2, "kind": {"type": "terminal", "run": dict(run, sequence=2, state="stopped")}},
        {"seq": 3, "kind": {"type": "reset", "run": run}},
    ]
    assert host_runner._apply_events(run, events[:1]) == dict(run, tools=[])
    assert host_runner._apply_events(run, events)["state"] == "stopped"


def test_only_a_newer_terminal_snapshot_for_this_session_can_correct_a_failed_reset():
    failed = dict(RUN, state="failed", sequence=2)
    final = dict(RUN, state="succeeded", sequence=9, assistantText="done")
    ignored = [
        {"seq": 2, "kind": {"type": "terminal", "run": final}},
        {"seq": 3, "kind": {"type": "reset", "run": final}},
        {"seq": 4, "kind": {"type": "terminal", "run": dict(final, sessionId="other")}},
        {"seq": 5, "kind": {"type": "terminal", "run": dict(final, id="other")}},
        {"seq": 6, "kind": {"type": "terminal", "run": RUN}},
        {"kind": {"type": "terminal", "run": final}},
    ]
    assert host_runner._apply_events(failed, ignored) == dict(failed, tools=[])
    events = [
        {"seq": 2, "kind": {"type": "reset", "run": failed}},
        *ignored,
        {"seq": 9, "kind": {"type": "terminal", "run": final}},
        {"seq": 10, "kind": {"type": "text_delta", "delta": "late"}},
    ]
    assert host_runner._apply_events(RUN, events) == dict(final, tools=[])


async def test_web_submit_uses_the_same_readiness_budget_and_request_id(monkeypatch):
    from fastapi import Response

    from src.platform.agent import web_host_router

    client = _Client([_not_ready(), RUN])
    runner = _runner(monkeypatch, client)

    async def owner(*_args):
        return "owner-1"

    monkeypatch.setattr(web_host_router, "_authorize", owner)
    body = web_host_router.WebHostTurnSubmit(request_id="web-key", prompt="hi")
    result = await web_host_router.submit_host_turn("proj-1", body, Response(), runner=runner)
    assert result["id"] == "run-1"
    assert client.requests == ["web-key", "web-key"]


async def test_web_turn_cannot_write_into_slack_context_before_wake(monkeypatch):
    from fastapi import Response
    from src.platform.agent import web_host_router

    async def owner(*_args):
        return "owner-1"

    def is_slack(user, project, sid):
        assert (user, project, sid) == ("owner-1", "proj-1", "slack-session")
        return True

    monkeypatch.setattr(web_host_router, "_authorize", owner)
    body = web_host_router.WebHostTurnSubmit(request_id="web-key", prompt="private", session_id="slack-session")
    with pytest.raises(HTTPException) as denied:
        await web_host_router.submit_host_turn(
            "proj-1", body, Response(), runner=object(), is_slack_session=is_slack
        )
    assert denied.value.status_code == 409
    assert denied.value.detail["code"] == "slack_private_chat_required"


def test_unconfigured_session_guard_fails_closed():
    from src.platform.agent.web_host_router import get_slack_session_check

    with pytest.raises(HTTPException) as denied:
        get_slack_session_check()("owner-1", "proj-1", "unverified-session")
    assert denied.value.status_code == 503


def test_late_confirmation_clears_uncertainty_and_rejects_other_run_events():
    run = dict(RUN, errorCode="outcome_unknown")
    events = [
        {"runId": "elsewhere", "seq": 2, "kind": {"type": "text_delta", "delta": "wrong"}},
        {"seq": 3, "kind": {"type": "reset", "run": dict(run, sessionId="another")}},
        {"seq": 4, "kind": {"type": "state_changed", "state": "running"}},
    ]
    assert host_runner._apply_events(run, events) == dict(RUN, tools=[], sequence=4)


async def test_expired_submit_budget_stops_waiting_and_never_resends(monkeypatch):
    import asyncio

    class Slow(_Client):
        async def submit(self, *, request_id, **_):
            self.requests.append(request_id)
            await asyncio.sleep(0.15)
            return RUN

    client = Slow([])
    runner = _runner(monkeypatch, client, remaining=0.03)
    with pytest.raises(HTTPException) as raised:
        await runner.submit_async("owner", _turn())
    assert raised.value.detail["code"] == "outcome_unknown"
    assert len(client.requests) == 1
