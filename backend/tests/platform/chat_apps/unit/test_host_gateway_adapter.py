"""Chat Apps Gateway (Slack) wired to the cloud computer's PuppyOne Host (step 15b).

Drives ``chat_apps.gateway.Gateway`` end to end against ``HostAgentRunner``
speaking real SSH Channel 1 (``puppyone-agent-session``) to a fake Host device
over ``HostGateway``: question -> Host turn -> approval prompt in Slack ->
owner Approve / Stop -> edited reply -> legacy no-host notice.
"""

from __future__ import annotations

import asyncio
import base64
import json
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from uuid import UUID

import asyncssh
import pytest

from src.platform.agent.host_runner import HostAgentRunner, durable_run_to_snapshot
from src.platform.chat_apps.gateway import Gateway
from src.platform.chat_apps.ports import Message, Pacing, Sent
from src.platform.hosts.agent_client import AGENT_SESSION_SUBSYSTEM
from src.platform.hosts.gateway import GATEWAY_INSTANCE, DeviceConnection, HostGateway
from src.platform.hosts.ssh_authority import HostSshAuthority
from src.platform.hosts.tunnel import device_tunnel_frame

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
PROJECT = "proj-cloud-1"
DEVICE = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
FOLDER = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
EPOCH = UUID("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")


def _running_machine(_owner, _project, _wake):
    return {"state": "running", "user_id": OWNER, "host_device_id": str(DEVICE)}


class _HostRepo:
    def __init__(self, pub_hex: str):
        self.pub_hex = pub_hex

    def command(self, name: str, **params):
        if name == "host_folder_admit":
            assert params["p_actor"] == OWNER and params["p_folder"] == str(FOLDER)
            return {
                "device_id": str(DEVICE),
                "gateway_instance": GATEWAY_INSTANCE,
                "epoch": str(EPOCH),
            }
        if name == "host_file_event_record":
            return None
        if name == "host_device_key":
            assert params["p_owner"] == OWNER and params["p_device"] == str(DEVICE)
            return {"public_key": self.pub_hex}
        if name == "host_device_catalog":
            assert params["p_owner"] == OWNER
            return [
                {
                    "id": str(DEVICE),
                    "name": "Cloud computer",
                    "online": True,
                    "folders": [
                        {
                            "id": str(FOLDER),
                            "name": "workspace",
                            "capabilities": ["folder.read", "folder.write", "folder.agent"],
                        }
                    ],
                }
            ]
        raise AssertionError(f"unexpected {name}: {params}")


class _Channel1Session(asyncssh.SSHServerSession):
    def __init__(self, state: dict):
        self._state = state
        self._chan = None
        self._buf = ""

    def connection_made(self, chan):
        self._chan = chan

    def subsystem_requested(self, subsystem: str) -> bool:
        return subsystem == AGENT_SESSION_SUBSYSTEM

    def data_received(self, data: str, datatype):
        self._buf += data
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            if not line.strip():
                continue
            wire = json.loads(line)
            self._chan.write(json.dumps(self._dispatch(wire["id"], wire["request"])) + "\n")

    def _dispatch(self, req_id: int, req: dict) -> dict:
        self._state["requests"].append(req)
        op = req["op"]
        if op == "submit":
            turn = req["turn"]
            prompt = "".join(p.get("text", "") for p in turn.get("parts") or [])
            run_id = f"run-{len(self._state['runs']) + 1}"
            session_id = turn.get("sessionId") or "sess-slack-1"
            run = {
                "id": run_id,
                "sessionId": session_id,
                "requestId": turn["requestId"],
                "providerId": turn.get("providerId") or "puppyone-agent",
                "prompt": prompt,
                "state": "waiting_approval",
                "sequence": 1,
                "assistantText": "",
                "tools": [
                    {
                        "callId": "call-write-1",
                        "name": "write",
                        "input": {"path": "/workspace/report.md"},
                        "state": "waiting",
                    }
                ],
                "createdAt": "2026-12-10T12:00:00+00:00",
                "updatedAt": "2026-12-10T12:00:01+00:00",
            }
            self._state["runs"][run_id] = run
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        if op == "get_runs":
            runs = [
                r for r in self._state["runs"].values() if r["sessionId"] == req["session_id"]
            ]
            return {"id": req_id, "result": {"kind": "runs", "runs": runs}}
        if op == "poll_events":
            return {"id": req_id, "result": {"kind": "events", "events": []}}
        if op == "control":
            run = self._state["runs"][req["run_id"]]
            action = req["action"]
            if action["action"] == "resolve_approval":
                if action["allow"]:
                    run["state"] = "succeeded"
                    run["tools"][0]["state"] = "completed"
                    run["assistantText"] = "Updated report.md from Host."
                else:
                    run["state"] = "failed"
                    run["tools"][0]["state"] = "rejected"
                run["updatedAt"] = "2026-12-10T12:00:05+00:00"
            elif action["action"] == "stop":
                run["state"] = "stopped"
                run["stopRequested"] = True
                run["updatedAt"] = "2026-12-10T12:00:06+00:00"
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        return {"id": req_id, "error": {"code": "unsupported", "message": op, "retryable": False}}


class _HostSshServer(asyncssh.SSHServer):
    def __init__(self, state: dict):
        self._state = state

    def begin_auth(self, username: str) -> bool:
        return True

    def validate_certificate(self, username: str, cert) -> bool:
        return username == str(FOLDER)

    def session_requested(self):
        return _Channel1Session(self._state)


class _DeviceWs:
    def __init__(self, gateway: HostGateway, host_key: asyncssh.SSHKey, ca_pub: str, state: dict):
        self.gateway = gateway
        self.host_key = host_key
        self.ca_pub = ca_pub
        self.state = state
        self._server = None
        self._port = None
        self._streams: dict[str, tuple[asyncio.StreamWriter, asyncio.Task]] = {}

    async def _ensure_server(self) -> int:
        if self._port is not None:
            return self._port
        authorized = asyncssh.import_authorized_keys(
            f'cert-authority,principals="{DEVICE}" {self.ca_pub}\n'
        )
        self._server = await asyncssh.create_server(
            lambda: _HostSshServer(self.state),
            "127.0.0.1",
            0,
            server_host_keys=[self.host_key],
            authorized_client_keys=authorized,
            encoding="utf-8",
        )
        self._port = self._server.sockets[0].getsockname()[1]
        return self._port

    async def send_json(self, frame: dict):
        conn = self.gateway.connections[DEVICE]
        kind = frame.get("type")
        if kind == "tunnel_open":
            sid = frame["stream"]
            reader, writer = await asyncio.open_connection("127.0.0.1", await self._ensure_server())
            device_tunnel_frame(conn, {"type": "tunnel_opened", "stream": sid})

            async def pump():
                try:
                    while True:
                        chunk = await reader.read(32768)
                        if not chunk:
                            break
                        device_tunnel_frame(
                            conn,
                            {
                                "type": "tunnel_data",
                                "stream": sid,
                                "data": base64.b64encode(chunk).decode("ascii"),
                            },
                        )
                except (OSError, asyncio.CancelledError):
                    pass
                finally:
                    device_tunnel_frame(conn, {"type": "tunnel_close", "stream": sid})
                    writer.close()

            self._streams[sid] = (writer, asyncio.create_task(pump()))
        elif kind == "tunnel_data":
            entry = self._streams.get(frame["stream"])
            if entry:
                writer, _ = entry
                writer.write(base64.b64decode(frame["data"]))
                await writer.drain()
        elif kind == "tunnel_close":
            entry = self._streams.pop(frame["stream"], None)
            if entry:
                writer, task = entry
                with suppress(Exception):
                    writer.close()
                task.cancel()

    async def close(self):
        for writer, task in list(self._streams.values()):
            task.cancel()
            with suppress(Exception):
                writer.close()
        self._streams.clear()
        if self._server:
            self._server.close()
            await self._server.wait_closed()


class FakeSlack:
    def __init__(self):
        self.sent: list[Message] = []
        self.edits: list[Message] = []
        self.notices: list[str] = []

    def pacing(self, _target) -> Pacing:
        return Pacing(min_edit_seconds=0.0, max_text=4000, steps=True)

    async def send(self, _target, message: Message) -> Sent:
        self.sent.append(message)
        return Sent(message_id=f"ts-{len(self.sent)}", ref={})

    async def edit(self, _target, sent: Sent, message: Message) -> Sent:
        self.edits.append(message)
        return sent

    async def notify(self, _target, text: str) -> None:
        self.notices.append(text)


class FakeChatRepo:
    def __init__(self):
        self.conversation = {
            "id": "conv-1",
            "platform": "slack",
            "connection_id": None,
            "external_chat_id": "C123",
            "display_name": "#general",
            "chat_kind": "group",
            "state": "active",
            "enabled": True,
            "stopped_reason": None,
            "project_id": PROJECT,
            "org_id": "org-1",
            "owner_user_id": OWNER,
            "owner_external_id": "U-OWNER",
            "owner_name": "Alice",
            "workspace_name": "Acme",
            "who_can_ask": "owner",
            "locale": "en",
        }
        self.thread = {"id": "th-1", "external_thread_key": "T1", "agent_session_id": None}
        self.inbox_queue: list[dict] = []
        self.finished: list[dict] = []
        self.replies: dict[str, dict] = {}
        self.reply_queue: list[str] = []

    def enqueue_inbox(self, row: dict):
        self.inbox_queue.append(row)

    def gateway(self, action: str, _worker: str, **payload):
        if action == "claim_inbox":
            return self.inbox_queue.pop(0) if self.inbox_queue else None
        if action == "context":
            return {
                "conversation": self.conversation,
                "thread": self.thread,
                "active_run": None,
                "waiting": 0,
                "used_units": 0,
                "daily_limit": 100,
            }
        if action == "thread":
            if payload.get("agent_session_id"):
                self.thread["agent_session_id"] = payload["agent_session_id"]
            return dict(self.thread)
        if action == "finish_inbox":
            self.finished.append(payload)
            reply_spec = payload.get("reply")
            if reply_spec and reply_spec.get("run_id"):
                if payload.get("agent_session_id"):
                    self.thread["agent_session_id"] = payload["agent_session_id"]
                rid = f"reply-{len(self.replies) + 1}"
                self.replies[rid] = {
                    "id": rid,
                    "fence": "f1",
                    "run_id": reply_spec["run_id"],
                    "inbox_id": payload["id"],
                    "thread_id": payload["thread_id"],
                    "state": "open",
                    "attempts": 0,
                    "payload": dict(reply_spec.get("payload") or {}),
                    "rendered_digest": None,
                    "done_notice_sent": False,
                }
                self.reply_queue.append(rid)
            return None
        if action == "sync_runs":
            return {"synced": 0}
        if action == "renew_lease":
            if "slack_run_id" in payload:
                assert payload["slack_run_id"] == self.replies[payload["id"]]["run_id"]
                assert payload["session_id"] == self.thread["agent_session_id"]
            return {}
        if action == "claim_reply":
            if not self.reply_queue:
                return None
            rid = self.reply_queue.pop(0)
            return {
                "reply": self.replies[rid],
                "conversation": self.conversation,
                "thread": self.thread,
                "inbox": {
                    "id": self.replies[rid]["inbox_id"], "platform": "slack", "kind": "question",
                    "run_id": self.replies[rid]["run_id"], "thread_id": self.thread["id"],
                    "conversation_id": self.conversation["id"], "external_chat_id": "C123",
                    "asker_external_id": "U-OWNER", "asker_label": "Alice",
                },
            }
        if action == "save_reply":
            reply = self.replies[payload["id"]]
            for key in ("state", "rendered_digest", "attempts", "done_notice_sent"):
                if key in payload and payload[key] is not None:
                    reply[key] = payload[key]
            if "payload" in payload and payload["payload"] is not None:
                reply["payload"] = {**(reply.get("payload") or {}), **payload["payload"]}
            if reply["state"] != "done" and reply["state"] != "abandoned":
                self.reply_queue.append(reply["id"])
            return reply
        if action == "reply_info":
            reply = self.replies.get(payload["id"])
            if not reply:
                return None
            return {
                "id": reply["id"],
                "run_id": reply["run_id"],
                "state": reply["state"],
                "project_id": self.conversation["project_id"],
                "agent_session_id": self.thread.get("agent_session_id"),
                "payload": dict(reply.get("payload") or {}),
                "owner_user_id": OWNER,
                "owner_external_id": "U-OWNER",
                "owner_name": "Alice",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "locale": "en",
            }
        raise AssertionError(f"unexpected chat repo action {action}: {payload}")


@pytest.mark.asyncio
async def test_slack_message_flows_through_gateway_to_host_and_relays_reply_and_approval():
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    pub_hex = base64.b64decode(host_key.export_public_key("openssh").decode().split()[1])[-32:].hex()

    host_repo = _HostRepo(pub_hex)
    host_gateway = HostGateway(repository=host_repo)
    state = {"requests": [], "runs": {}}
    ws = _DeviceWs(host_gateway, host_key, authority.public_key(), state)
    host_gateway.connections[DEVICE] = DeviceConnection(DEVICE, EPOCH, ws, owner=OWNER)

    runner = HostAgentRunner(
        machine_resolver=_running_machine,
        host_repository=host_repo,
        gateway=host_gateway,
        authority=authority,
    )
    chat_repo = FakeChatRepo()
    slack = FakeSlack()
    now = [datetime(2026, 12, 10, 12, 0, 2, tzinfo=UTC)]
    gw = Gateway(chat_repo, runner, {"slack": slack}, clock=lambda: now[0])

    try:
        # 1. Slack mention arrives -> Gateway submits turn over SSH Channel 1 to Host
        chat_repo.enqueue_inbox(
            {
                "id": "in-1",
                "message_key": "msg-1",
                "fence": "f1",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "question",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {
                    "text": "Update report.md",
                    "mentioned": True,
                    "trust": "member",
                    "chat_kind": "group",
                },
            }
        )
        assert await gw.inbox_once() is True
        assert chat_repo.finished[-1]["outcome"] == "submitted"
        assert chat_repo.thread["agent_session_id"] == "sess-slack-1"
        assert len(state["runs"]) == 1

        # 2. Reply loop polls Host -> sends Slack message with Approve/Deny button
        assert await gw.reply_once() is True
        assert len(slack.sent) == 1
        assert slack.sent[0].approval == ("reply-1", "call-write-1")
        assert slack.sent[0].final is False

        # 3. Non-owner clicking Approve is rejected without touching Host
        chat_repo.enqueue_inbox(
            {
                "id": "in-2",
                "message_key": "msg-2",
                "fence": "f2",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "kind": "approve",
                "asker_external_id": "U-OTHER",
                "payload": {"action_value": "allow|reply-1|call-write-1"},
            }
        )
        assert await gw.inbox_once() is True
        assert chat_repo.finished[-1]["outcome"] == "approval_not_owner"
        assert state["runs"]["run-1"]["state"] == "waiting_approval"

        # 4. Owner clicking Approve resolves approval on Host over Channel 1
        chat_repo.enqueue_inbox(
            {
                "id": "in-3",
                "message_key": "msg-3",
                "fence": "f3",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "kind": "approve",
                "asker_external_id": "U-OWNER",
                "payload": {"action_value": "allow|reply-1|call-write-1"},
            }
        )
        assert await gw.inbox_once() is True
        assert chat_repo.finished[-1]["outcome"] == "approved"
        assert state["runs"]["run-1"]["state"] == "succeeded"

        # 5. Reply loop edits Slack message with the final Host reply
        now[0] += timedelta(seconds=5)
        assert await gw.reply_once() is True
        assert len(slack.edits) == 1
        assert slack.edits[0].final is True
        assert "Updated report.md from Host." in slack.edits[0].text
        assert chat_repo.replies["reply-1"]["state"] == "done"

        # 6. Stop command reaches Host over Channel 1 for a second run
        chat_repo.enqueue_inbox(
            {
                "id": "in-4",
                "message_key": "msg-4",
                "fence": "f4",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "question",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {
                    "text": "Run another task",
                    "mentioned": True,
                    "trust": "member",
                    "chat_kind": "group",
                },
            }
        )
        assert await gw.inbox_once() is True
        chat_repo.enqueue_inbox(
            {
                "id": "in-5",
                "message_key": "msg-5",
                "fence": "f5",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "kind": "stop",
                "asker_external_id": "U-OWNER",
                "payload": {"action_value": "reply-2"},
            }
        )
        assert await gw.inbox_once() is True
        assert state["runs"]["run-2"]["state"] == "stopped"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_slack_message_on_legacy_computer_without_host_replies_clear_notice():
    runner = HostAgentRunner(
        machine_resolver=lambda _owner, _project, _wake: {"host_device_id": None},
    )
    chat_repo = FakeChatRepo()
    slack = FakeSlack()
    gw = Gateway(chat_repo, runner, {"slack": slack})

    chat_repo.enqueue_inbox(
        {
            "id": "in-legacy",
            "message_key": "msg-legacy",
            "fence": "f1",
            "attempts": 1,
            "created_at": datetime.now(UTC).isoformat(),
            "platform": "slack",
            "external_chat_id": "C123",
            "external_thread_key": "T1",
            "kind": "question",
            "asker_external_id": "U-OWNER",
            "asker_label": "Alice",
            "payload": {
                "text": "Hello old machine",
                "mentioned": True,
                "trust": "member",
                "chat_kind": "group",
            },
        }
    )
    assert await gw.inbox_once() is True
    assert chat_repo.finished[-1]["outcome"] == "refused:cloud_computer_no_host"
    assert len(slack.sent) == 1
    assert "cloud computer" in slack.sent[0].text.lower()


@pytest.mark.asyncio
async def test_slack_message_when_computer_hours_ran_out_replies_no_hours_without_waiting():
    """A wake refused for exhausted hours answers "no hours left" at once, not a timeout."""
    calls = []

    def resolver(_owner, _project, wake):
        calls.append(wake)
        return {
            "state": "paused",
            "host_device_id": str(DEVICE),
            "open_requested": True,
            "operation_error": "workbench_hours_exhausted",
            "operation_retryable": False,
        }

    runner = HostAgentRunner(machine_resolver=resolver, host_wait_seconds=30.0)
    chat_repo = FakeChatRepo()
    slack = FakeSlack()
    gw = Gateway(chat_repo, runner, {"slack": slack})

    chat_repo.enqueue_inbox(
        {
            "id": "in-hours",
            "message_key": "msg-hours",
            "fence": "f1",
            "attempts": 1,
            "created_at": datetime.now(UTC).isoformat(),
            "platform": "slack",
            "external_chat_id": "C123",
            "external_thread_key": "T1",
            "kind": "question",
            "asker_external_id": "U-OWNER",
            "asker_label": "Alice",
            "payload": {
                "text": "Run report",
                "mentioned": True,
                "trust": "member",
                "chat_kind": "group",
            },
        }
    )
    started = asyncio.get_running_loop().time()
    assert await gw.inbox_once() is True
    assert asyncio.get_running_loop().time() - started < 5
    assert calls == [True]
    assert chat_repo.finished[-1]["outcome"] == "refused:runtime_credit_unavailable"
    assert len(slack.sent) == 1
    assert "hours" in slack.sent[0].text.lower()


def test_durable_run_to_snapshot_applies_events_and_extracts_tool_media():
    run = {
        "id": "run-x",
        "sessionId": "sess-x",
        "state": "running",
        "assistantText": "Part 1 ",
        "tools": [
            {
                "callId": "c1",
                "name": "bash",
                "input": {"command": "echo hi"},
                "state": "completed",
                "media": [{"mimeType": "image/png", "dataBase64": "iVBORw0KGgo="}],
            }
        ],
        "createdAt": "2026-12-10T12:00:00+00:00",
        "updatedAt": "2026-12-10T12:00:01+00:00",
    }
    events = [
        {"runId": "run-x", "seq": 1, "kind": {"type": "text_delta", "delta": "Part 2"}},
        {"runId": "run-x", "seq": 2, "kind": {"type": "state_changed", "state": "succeeded"}},
    ]
    snap = durable_run_to_snapshot(run, events=events)
    assert snap["state"] == "succeeded"
    assert snap["snapshot"]["text"] == "Part 1 Part 2"
    assert snap["tools"][0]["call_id"] == "c1"
    assert snap["tools"][0]["result"]["content"][0]["type"] == "image"


@pytest.mark.asyncio
async def test_slack_message_on_host_timeout_replies_readable_notice():
    """When waking/waiting for the cloud computer Host times out, Slack gets a clear message."""
    from fastapi import HTTPException

    class TimingOutRunner:
        async def submit_async(self, _owner, _request, *, interactive=True):
            raise HTTPException(
                503,
                {
                    "code": "cloud_computer_host_timeout",
                    "message": "Cloud computer Host did not come online in time.",
                },
            )

    chat_repo = FakeChatRepo()
    slack = FakeSlack()
    gw = Gateway(chat_repo, TimingOutRunner(), {"slack": slack})

    chat_repo.enqueue_inbox(
        {
            "id": "in-timeout",
            "message_key": "msg-timeout",
            "fence": "f1",
            "attempts": 1,
            "created_at": datetime.now(UTC).isoformat(),
            "platform": "slack",
            "external_chat_id": "C123",
            "external_thread_key": "T1",
            "kind": "question",
            "asker_external_id": "U-OWNER",
            "asker_label": "Alice",
            "payload": {
                "text": "Run report",
                "mentioned": True,
                "trust": "member",
                "chat_kind": "group",
            },
        }
    )
    assert await gw.inbox_once() is True
    assert chat_repo.finished[-1]["outcome"] == "refused:cloud_computer_host_timeout"
    assert len(slack.sent) == 1
    assert "wake" in slack.sent[0].text.lower() or "timed out" in slack.sent[0].text.lower()
    assert "something went wrong" not in slack.sent[0].text.lower()


@pytest.mark.asyncio
async def test_gateway_restart_with_fresh_runner_can_relay_approve_stop_and_cleans_up():
    """Step 17e.1: a brand-new HostAgentRunner after gateway restart still relays, approves, stops, and frees terminal runs."""
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    pub_hex = base64.b64decode(host_key.export_public_key("openssh").decode().split()[1])[-32:].hex()

    host_repo = _HostRepo(pub_hex)
    host_gateway = HostGateway(repository=host_repo)
    state = {"requests": [], "runs": {}}
    ws = _DeviceWs(host_gateway, host_key, authority.public_key(), state)
    host_gateway.connections[DEVICE] = DeviceConnection(DEVICE, EPOCH, ws, owner=OWNER)

    def make_runner():
        return HostAgentRunner(
            machine_resolver=_running_machine,
            host_repository=host_repo,
            gateway=host_gateway,
            authority=authority,
        )

    chat_repo = FakeChatRepo()
    slack = FakeSlack()
    now = [datetime(2026, 12, 10, 12, 0, 2, tzinfo=UTC)]

    try:
        # Process 1 submits a turn that pauses for approval.
        runner1 = make_runner()
        gw1 = Gateway(chat_repo, runner1, {"slack": slack}, clock=lambda: now[0])
        chat_repo.enqueue_inbox(
            {
                "id": "in-restart-1",
                "message_key": "msg-restart-1",
                "fence": "f1",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "question",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {
                    "text": "Edit report.md",
                    "mentioned": True,
                    "trust": "member",
                    "chat_kind": "group",
                },
            }
        )
        assert await gw1.inbox_once() is True
        assert chat_repo.finished[-1]["outcome"] == "submitted"
        reply_id = next(iter(chat_repo.replies))
        assert chat_repo.replies[reply_id]["payload"].get("host_run") is not None

        # Simulate gateway process restart: brand-new HostAgentRunner with empty _runs!
        runner2 = make_runner()
        assert runner2._runs == {}
        gw2 = Gateway(chat_repo, runner2, {"slack": slack}, clock=lambda: now[0])

        # 1. Relay still polls the Host and sends the approval card.
        assert await gw2.reply_once() is True
        assert len(slack.sent) == 1
        assert slack.sent[0].approval is not None

        # Simulate a second restart before the user clicks Approve!
        runner3 = make_runner()
        assert runner3._runs == {}
        gw3 = Gateway(chat_repo, runner3, {"slack": slack}, clock=lambda: now[0])
        now[0] += timedelta(seconds=2)
        chat_repo.enqueue_inbox(
            {
                "id": "in-restart-approve",
                "message_key": "msg-restart-approve",
                "fence": "f1",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "approve",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {"action_value": f"allow|{reply_id}|call-write-1"},
            }
        )
        assert await gw3.inbox_once() is True
        assert chat_repo.finished[-1]["outcome"] == "approved"
        assert any(
            r["op"] == "control" and r["action"]["action"] == "resolve_approval"
            for r in state["requests"]
        )

        # Relay finishes the run and cleans up in-memory _runs AND persisted host_run!
        now[0] += timedelta(seconds=5)
        assert await gw3.reply_once() is True
        assert chat_repo.replies[reply_id]["state"] == "done"
        assert runner3._runs == {}
        assert chat_repo.replies[reply_id]["payload"].get("host_run") is None

        # 2. Submit another turn, then restart before pressing Stop!
        now[0] += timedelta(seconds=2)
        chat_repo.enqueue_inbox(
            {
                "id": "in-restart-2",
                "message_key": "msg-restart-2",
                "fence": "f1",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "question",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {
                    "text": "Run long job",
                    "mentioned": True,
                    "trust": "member",
                    "chat_kind": "group",
                },
            }
        )
        assert await gw3.inbox_once() is True
        reply_id_2 = sorted(chat_repo.replies.keys())[-1]

        runner4 = make_runner()
        assert runner4._runs == {}
        gw4 = Gateway(chat_repo, runner4, {"slack": slack}, clock=lambda: now[0])
        now[0] += timedelta(seconds=2)
        chat_repo.enqueue_inbox(
            {
                "id": "in-restart-stop",
                "message_key": "msg-restart-stop",
                "fence": "f1",
                "attempts": 1,
                "created_at": now[0].isoformat(),
                "platform": "slack",
                "external_chat_id": "C123",
                "external_thread_key": "T1",
                "kind": "stop",
                "asker_external_id": "U-OWNER",
                "asker_label": "Alice",
                "payload": {"action_value": reply_id_2},
            }
        )
        assert await gw4.inbox_once() is True
        assert any(
            r["op"] == "control" and r["action"]["action"] == "stop"
            for r in state["requests"]
        )
        assert runner4._runs == {}
    finally:
        await ws.close()
