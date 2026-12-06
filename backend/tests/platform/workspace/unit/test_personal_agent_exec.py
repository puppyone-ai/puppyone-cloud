"""Unit tests for Personal Agent VM thin `execd` ticket & WebSocket bridge."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.personal_agent_exec import (
    SUBPROTOCOL,
    TICKET_PREFIX,
    PersonalAgentExecBridge,
    PersonalAgentExecTickets,
    exec_ticket_from_protocols,
    validate_upstream_frame,
)


def _personal_row(user_id="user-alice", project_id="proj-1", state="running", artifact="img@sha256:v2"):
    return {
        "id": "wb-alice",
        "project_id": project_id,
        "user_id": user_id,
        "generation": "gen-1",
        "state": state,
        "workbench_kind": "personal_agent",
        "collaboration_mode": "fly_host_export",
        "binding": {"provider": "fly", "profile": "personal_agent", "artifact": artifact},
        "resource": {"provider": "fly", "resource_id": "m-1", "image_id": artifact},
    }


def test_exec_ticket_is_single_use_project_bound_and_rejects_forgery_and_expiry():
    now = [1000.0]
    tickets = PersonalAgentExecTickets(secret="test-secret-key", clock=lambda: now[0])
    row = _personal_row()

    token, expires = tickets.issue(row, user="user-alice")
    assert expires == 1060
    assert exec_ticket_from_protocols(f"{SUBPROTOCOL}, {TICKET_PREFIX}{token}") == token

    # Wrong project fails
    with pytest.raises(PermissionError):
        tickets.redeem(token, "proj-other")

    # Tampered signature fails
    with pytest.raises(PermissionError):
        tickets.redeem(token[:-2] + "xx", "proj-1")

    # First redemption succeeds
    claims = tickets.redeem(token, "proj-1")
    assert claims["sub"] == "user-alice"
    assert claims["workbench"] == "wb-alice"

    # Replay fails
    with pytest.raises(PermissionError):
        tickets.redeem(token, "proj-1")

    # Expired ticket fails
    token2, _ = tickets.issue(row, user="user-alice")
    now[0] += 120.0
    with pytest.raises(PermissionError):
        tickets.redeem(token2, "proj-1")


def test_validate_upstream_frame_enforces_primitive_and_binary_allowlists():
    # Allowed native CLI spawn (codex app-server)
    encoded, err = validate_upstream_frame(
        json.dumps(
            {
                "type": "proc.spawn",
                "req_id": "r1",
                "binary": "codex",
                "args": ["app-server", "--listen", "stdio://"],
            }
        )
    )
    assert err is None
    assert encoded.endswith(b"\n")
    assert json.loads(encoded.decode())["binary"] == "codex"

    # Allowed attach / stdin / stat / loopback / stop
    for frame in [
        {"type": "proc.attach", "req_id": "r2", "proc_id": "p1", "from_seq": 3},
        {"type": "proc.stdin", "proc_id": "p1", "data": "{}\n"},
        {"type": "proc.stop", "req_id": "r3", "proc_id": "p1", "force": False},
        {"type": "fs.stat_non_empty", "req_id": "r4", "relative_paths": [".codex/auth.json"]},
        {"type": "loopback.replay", "req_id": "r5", "proc_id": "p1", "port": 1455, "path_and_query": "/auth/callback"},
        {"type": "ping", "req_id": "r6"},
    ]:
        enc, e = validate_upstream_frame(json.dumps(frame))
        assert e is None and enc is not None

    # Disallowed arbitrary shell / binary blocked at Control Plane
    for bad_bin in ["bash", "sh", "curl", "python3", "../codex", ""]:
        enc, e = validate_upstream_frame(
            json.dumps({"type": "proc.spawn", "req_id": "bad", "binary": bad_bin, "args": []})
        )
        assert enc is None
        assert e["code"] == "binary_not_allowed"
        assert e["req_id"] == "bad"

    # Disallowed unknown op blocked
    enc, e = validate_upstream_frame(json.dumps({"type": "fs.read_file", "req_id": "bad2", "path": ".codex/auth.json"}))
    assert enc is None
    assert e["code"] == "unsupported_operation"
    assert e["req_id"] == "bad2"


@pytest.mark.asyncio
async def test_issue_ticket_self_heals_legacy_vm_lacking_thin_executor(monkeypatch):
    old_row = _personal_row(artifact="img@sha256:old")
    new_row = _personal_row(artifact="img@sha256:new")
    repo = SimpleNamespace(personal_agent_get=Mock(return_value=old_row))
    svc = SimpleNamespace(
        context=Mock(return_value=({"revision": {"v": 1}}, object())),
        repository=repo,
        _maybe_refresh_personal_agent_image=AsyncMock(return_value=new_row),
    )

    old_chan = SimpleNamespace(
        connect=AsyncMock(),
        control=AsyncMock(return_value={"workbench_lifecycle": 1, "agent_host": 1}),
        close=AsyncMock(),
    )
    new_chan = SimpleNamespace(
        connect=AsyncMock(),
        control=AsyncMock(return_value={"workbench_lifecycle": 1, "agent_host": 1, "thin_executor": 1}),
        close=AsyncMock(),
    )
    monkeypatch.setattr(
        "src.platform.workspace.personal_agent_exec.WorkbenchChannel",
        lambda r, purpose="lifecycle": old_chan if r["binding"]["artifact"] == "img@sha256:old" else new_chan,
    )

    bridge = PersonalAgentExecBridge(svc, tickets=PersonalAgentExecTickets(secret="test-secret"))
    issued = await bridge.issue_ticket("user-alice", "proj-1")
    assert issued["protocol"] == SUBPROTOCOL
    assert issued["ticket_protocol_prefix"] == TICKET_PREFIX
    svc._maybe_refresh_personal_agent_image.assert_awaited_once_with("user-alice", old_row)


@pytest.mark.asyncio
async def test_issue_ticket_blocks_cross_user_access():
    bob_row = _personal_row(user_id="user-bob")
    svc = SimpleNamespace(
        context=Mock(return_value=({"revision": {"v": 1}}, object())),
        repository=SimpleNamespace(personal_agent_get=Mock(return_value=bob_row)),
    )
    bridge = PersonalAgentExecBridge(svc, tickets=PersonalAgentExecTickets(secret="test-secret"))
    with pytest.raises(WorkspaceError) as exc:
        await bridge.issue_ticket("user-alice", "proj-1")
    assert exc.value.status_code == 403
    assert exc.value.detail["code"] == "personal_agent_ownership_mismatch"


@pytest.mark.asyncio
async def test_bridge_filters_upstream_binaries_relays_downstream_ndjson_and_closes_cleanly():
    row = _personal_row()
    written = []
    sent_to_ws = []
    ws_messages = [
        {"type": "websocket.receive", "text": json.dumps({"type": "proc.spawn", "req_id": "bad", "binary": "sh", "args": []})},
        {"type": "websocket.receive", "text": json.dumps({"type": "proc.spawn", "req_id": "ok", "binary": "codex", "args": ["app-server", "--listen", "stdio://"]})},
        {"type": "websocket.disconnect"},
    ]

    class FakeWs:
        async def receive(self):
            await asyncio.sleep(0.01)
            return ws_messages.pop(0) if ws_messages else {"type": "websocket.disconnect"}

        async def send_text(self, text):
            sent_to_ws.append(json.loads(text))

    utf8_frame = (
        json.dumps({"type": "error", "code": "utf8_check", "message": "你好世界"}, ensure_ascii=False)
        + "\n"
    ).encode("utf-8")
    # Split right inside the 3-byte UTF-8 sequence of '你' to verify incremental decoding.
    split_idx = utf8_frame.index("你".encode("utf-8")) + 1
    downstream_chunks = [
        b'{"type":"proc.spawned","req_id":"ok","proc_id":"p1","pid":123}\n{"type":"proc.stdout","proc_id":"p1","seq":1,"data":"e30K","encoding":"base64"}\n',
        utf8_frame[:split_idx],
        utf8_frame[split_idx:],
        b"",
    ]

    class FakeStream:
        async def write(self, data):
            written.append(json.loads(data.decode()))

        async def read(self, _limit):
            if downstream_chunks:
                await asyncio.sleep(0.01)
                return downstream_chunks.pop(0)
            await asyncio.sleep(10)
            return b""

        async def close(self):
            pass

    fake_stream = FakeStream()
    fake_runtime = SimpleNamespace(
        running_connection=AsyncMock(return_value=object()),
        open_stream=AsyncMock(return_value=fake_stream),
        aclose=AsyncMock(),
    )
    svc = SimpleNamespace(
        channel_factory=Mock(return_value=SimpleNamespace(runtime=fake_runtime, connection=None)),
        repository=SimpleNamespace(personal_agent_get=Mock(return_value=row), activity=Mock()),
        context=Mock(return_value=({"revision": {"v": 1}}, object())),
    )
    bridge = PersonalAgentExecBridge(svc, tickets=PersonalAgentExecTickets(secret="test-secret"))
    await bridge.bridge(FakeWs(), row, {"user_id": "user-alice"})

    # Only the allowlisted `codex` spawn reached `execd`; `sh` was rejected with error frame to WS!
    assert len(written) == 1
    assert written[0]["binary"] == "codex"
    assert any(m.get("code") == "binary_not_allowed" and m.get("req_id") == "bad" for m in sent_to_ws)
    assert any(m.get("type") == "proc.spawned" and m.get("proc_id") == "p1" for m in sent_to_ws)
    assert any(m.get("type") == "proc.stdout" and m.get("seq") == 1 for m in sent_to_ws)
    assert any(m.get("code") == "utf8_check" and m.get("message") == "你好世界" for m in sent_to_ws)
    fake_runtime.open_stream.assert_awaited_once()
    assert fake_runtime.open_stream.await_args.args[1] == "agent_exec"
