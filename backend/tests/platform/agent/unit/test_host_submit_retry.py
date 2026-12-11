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
