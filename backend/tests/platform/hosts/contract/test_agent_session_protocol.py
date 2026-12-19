"""The backend's Channel 1 client speaks exactly the Rust Host's wire protocol.

``contracts/host-agent-session-v2.json`` is generated from the Host's own Rust
types (desktop ``core/workspace/src/workspace/hosts/agent_session/contract.rs``)
and copied here byte for byte; both repositories pin the same digest. These
tests replay its lines through :class:`HostAgentClient` and the run projections
that schedules, chat apps and the web proxy use, so a renamed field, a new
error code or a new terminal state on either side turns this file red instead
of failing silently against a real cloud computer.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from src.platform.agent.host_runner import (
    TERMINAL_RUN_STATES,
    _http_error_from_host,
    durable_run_to_snapshot,
    durable_run_to_web_run,
    session_summary_to_web_session,
)
from src.platform.hosts.agent_client import (
    AGENT_SESSION_SUBSYSTEM,
    MAX_AGENT_SESSION_LINE_BYTES,
    HostAgentClient,
    HostAgentError,
)

CONTRACT_PATH = Path(__file__).resolve().parents[5] / "contracts/host-agent-session-v2.json"
CONTRACT_BYTES = CONTRACT_PATH.read_bytes()
CONTRACT = json.loads(CONTRACT_BYTES)
# Same pin as the desktop's agent_session/contract.rs.
PINNED_SHA256 = "7dea1be9e748799960b9b83a245c146c32cfd1bc91415c98156d05a65b642808"

REQUESTS = CONTRACT["requests"]
REPLIES = CONTRACT["responses"]


def _request(case: str) -> dict:
    return REQUESTS[case]["request"]


def _result(case: str) -> dict:
    return REPLIES[case]["result"]


class _Stdin:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def write(self, data: str) -> None:
        self.lines.append(data)

    async def drain(self) -> None:
        return None


class _Stdout:
    def __init__(self, line: str) -> None:
        self._line = line

    async def readline(self) -> str:
        return self._line


class _Process:
    """Stands in for the SSH subsystem: records the request line, answers one reply line."""

    def __init__(self, reply: dict) -> None:
        self.stdin = _Stdin()
        self.stdout = _Stdout(json.dumps(reply) + "\n")


def _submit_args() -> dict:
    turn = _request("submit")["turn"]
    prompt = "".join(part["text"] for part in turn["parts"] if part["type"] == "text")
    attachments = [
        {
            "kind": part["kind"],
            "name": part["name"],
            "mime_type": part["mimeType"],
            "data_base64": part["dataBase64"],
        }
        for part in turn["parts"]
        if part["type"] == "attachment"
    ]
    return {
        "request_id": turn["requestId"],
        "prompt": prompt,
        "session_id": turn.get("sessionId"),
        "provider_id": turn.get("providerId"),
        "model_id": turn.get("modelId"),
        "effort": turn.get("effort"),
        "attachments": attachments,
    }


def _action(case: str) -> dict:
    return _request(case)["action"]


# (request case, how the backend makes that call, reply case, what the call returns)
CLIENT_CALLS = [
    ("capabilities", lambda c: c.capabilities(), "capabilities", lambda r: r["capabilities"]),
    (
        "list_sessions",
        lambda c: c.list_sessions(limit=_request("list_sessions")["limit"]),
        "sessions",
        lambda r: r["sessions"],
    ),
    (
        "get_runs",
        lambda c: c.get_runs(_request("get_runs")["session_id"]),
        "runs",
        lambda r: r["runs"],
    ),
    ("submit", lambda c: c.submit(**_submit_args()), "run", lambda r: r["run"]),
    (
        "receipt",
        lambda c: c.receipt(_request("receipt")["request_id"]),
        "receipt",
        lambda r: r["run"],
    ),
    (
        "receipt",
        lambda c: c.receipt(_request("receipt")["request_id"]),
        "receipt_unknown",
        lambda r: None,
    ),
    (
        "poll_events",
        lambda c: c.poll_events(
            _request("poll_events")["run_id"], after_seq=_request("poll_events")["after_seq"]
        ),
        "events_stream",
        lambda r: r["events"],
    ),
    ("control_stop", lambda c: c.stop(_request("control_stop")["run_id"]), "run", lambda r: r["run"]),
    (
        "control_resolve_approval",
        lambda c: c.resolve_approval(
            _request("control_resolve_approval")["run_id"],
            _action("control_resolve_approval")["call_id"],
            _action("control_resolve_approval")["decision_id"],
            allow=_action("control_resolve_approval")["allow"],
            decision=_action("control_resolve_approval")["decision"],
        ),
        "run",
        lambda r: r["run"],
    ),
    (
        "control_steer",
        lambda c: c.steer(_request("control_steer")["run_id"], _action("control_steer")["text"]),
        "run",
        lambda r: r["run"],
    ),
    (
        "control_answer_question",
        lambda c: c.resolve_question(
            _request("control_answer_question")["run_id"],
            _action("control_answer_question")["request_id"],
            answer=_action("control_answer_question")["answer"],
        ),
        "run",
        lambda r: r["run"],
    ),
    (
        "control_resolve_question",
        lambda c: c.resolve_question(
            _request("control_resolve_question")["run_id"],
            _action("control_resolve_question")["request_id"],
            answers=_action("control_resolve_question")["answers"],
            rejected=_action("control_resolve_question")["rejected"],
        ),
        "run",
        lambda r: r["run"],
    ),
]


def test_the_contract_is_the_pinned_copy_and_matches_the_client_constants():
    assert hashlib.sha256(CONTRACT_BYTES).hexdigest() == PINNED_SHA256, (
        "contracts/host-agent-session-v2.json changed: copy it byte for byte from the "
        "desktop repository and update the pin in both repositories"
    )
    assert CONTRACT["contract"] == "puppyone.host-agent-session"
    transport = CONTRACT["transport"]
    assert transport["ssh_subsystem"] == AGENT_SESSION_SUBSYSTEM
    assert transport["max_line_bytes"] == MAX_AGENT_SESSION_LINE_BYTES


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("request_case", "call", "reply_case", "returned"),
    CLIENT_CALLS,
    ids=[f"{request}->{reply}" for request, _, reply, _ in CLIENT_CALLS],
)
async def test_each_client_call_sends_the_host_request_and_reads_the_host_reply(
    request_case, call, reply_case, returned
):
    process = _Process(REPLIES[reply_case])
    client = HostAgentClient(process)

    result = await call(client)

    assert len(process.stdin.lines) == 1
    line = process.stdin.lines[0]
    assert line.endswith("\n") and "\n" not in line[:-1]
    assert json.loads(line) == REQUESTS[request_case]
    assert result == returned(_result(reply_case))


def test_the_client_speaks_only_v1_operations_and_known_control_actions():
    """v1 operations work against every Host; push frames never reach this client."""
    used_ops = {_request(case)["op"] for case, *_ in CLIENT_CALLS}
    assert used_ops == set(CONTRACT["operations"]["v1"])
    assert "subscribe_events" not in used_ops
    used_actions = {
        _request(case)["action"]["action"]
        for case, *_ in CLIENT_CALLS
        if _request(case)["op"] == "control"
    }
    assert used_actions <= set(CONTRACT["control_actions"])


@pytest.mark.asyncio
async def test_a_host_error_reply_keeps_its_code_and_maps_to_http():
    reply = REPLIES["error_conflict"]
    client = HostAgentClient(_Process(reply))

    with pytest.raises(HostAgentError) as raised:
        await client.stop("run-1")

    assert raised.value.code == reply["error"]["code"] == "conflict"
    assert raised.value.retryable is reply["error"]["retryable"]
    assert _http_error_from_host(raised.value).status_code == 409


def test_every_host_error_code_has_a_deliberate_http_status():
    from src.platform.agent import host_runner

    codes = set(CONTRACT["error_codes"])
    assert set(host_runner._HOST_ERROR_STATUS) <= codes, "mapping names a code the Host never sends"
    expected = {
        "unauthorized": 403,
        "permission_denied": 403,
        "not_found": 404,
        "conflict": 409,
        "invalid_input": 400,
        "payload_too_large": 413,
    }
    for code in codes:
        status = _http_error_from_host(HostAgentError(code, "x")).status_code
        assert status == expected.get(code, 503), code


def test_terminal_run_states_match_the_host():
    states = CONTRACT["run_states"]
    assert set(states["terminal"]) <= TERMINAL_RUN_STATES
    assert not set(states["active"]) & TERMINAL_RUN_STATES


@pytest.mark.parametrize('cursor', range(10))
def test_replaying_an_overlapping_prefix_converges_to_the_same_host_receipt(cursor):
    from src.platform.agent.host_runner import _apply_events

    events = _result('events_stream')['events']
    partial = _apply_events(_result('run')['run'], events[:cursor])
    receipt = _result('receipt')['run']
    replay = durable_run_to_web_run(partial, project_id='project', owner_user_id='me', events=events)
    assert replay['snapshot']['text'] == receipt['assistantText']
    assert replay['sequence'] == receipt['sequence']
    assert replay['state'] == receipt['state']
    assert [tool['state'] for tool in replay['tools']] == ['completed']


def test_chat_app_snapshot_folds_the_host_event_stream():
    admitted = _result("run")["run"]
    events = _result("events_stream")["events"]

    snap = durable_run_to_snapshot(admitted, events=events)

    deltas = "".join(e["kind"]["delta"] for e in events if e["kind"]["type"] == "text_delta")
    assert snap["snapshot"]["text"] == deltas == "Here is the summary."
    assert snap["state"] == "succeeded"
    assert snap["sequence"] == events[-1]["seq"]
    assert (snap["id"], snap["session_id"], snap["request_id"]) == (
        admitted["id"],
        admitted["sessionId"],
        admitted["requestId"],
    )
    completed = next(e["kind"]["tool"] for e in events if e["kind"]["type"] == "tool_completed")
    (tool,) = snap["tools"]
    assert tool["call_id"] == completed["callId"]
    assert tool["state"] == "completed"
    assert tool["output_text"] == completed["outputText"]
    media = completed["media"][0]
    assert tool["result"]["content"] == [
        {"type": "image", "mimeType": media["mimeType"], "data": media["dataBase64"]}
    ]


def test_chat_app_snapshot_reads_the_failure_code_and_snapshots():
    admitted = _result("run")["run"]

    failed = durable_run_to_snapshot(admitted, events=_result("events_failed")["events"])
    assert failed["state"] == "failed"
    assert failed["snapshot"]["code"] == "provider_error"

    final = _result("events_snapshots")["events"][-1]["kind"]["run"]
    replaced = durable_run_to_snapshot(admitted, events=_result("events_snapshots")["events"])
    assert replaced["state"] == final["state"]
    assert replaced["snapshot"]["text"] == final["assistantText"]
    assert replaced["sender_name"] == final["senderName"]
    assert replaced["sequence"] == final["sequence"]


def test_web_run_and_session_projections_read_the_host_shapes():
    admitted = _result("run")["run"]
    run = durable_run_to_web_run(
        admitted,
        project_id="proj-1",
        owner_user_id="owner-1",
        events=_result("events_stream")["events"],
    )
    assert run["state"] == "succeeded"
    assert run["snapshot"]["text"] == "Here is the summary."
    assert run["provider_id"] == admitted["providerId"]
    (tool,) = run["tools"]
    assert tool["state"] == "completed"
    kinds = [block["type"] for block in tool["result"]["content"]]
    assert kinds == ["text", "image"]

    summary = _result("sessions")["sessions"][0]
    session = session_summary_to_web_session(summary, owner_user_id="owner-1")
    assert (session["id"], session["title"], session["provider_id"]) == (
        summary["id"],
        summary["title"],
        summary["providerId"],
    )
    assert session["updated_at"] == summary["updatedAt"]
