"""Unit tests for the owner-only web cloud-computer Host proxy (step 17c)."""

from __future__ import annotations

import asyncio
import base64
import json
from uuid import UUID, uuid4

import asyncssh
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.platform.agent.host_runner import HostAgentRunner
from src.platform.auth.models import CurrentUser
from src.platform.hosts.gateway import (
    GATEWAY_INSTANCE,
    DeviceConnection,
    HostGateway,
    device_tunnel_frame,
)
from src.platform.hosts.ssh_authority import HostSshAuthority
from src.shared_types.grants import ProjectAction
from tests.authorization_fakes import authorization_for

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER = "11111111-1111-4111-8111-111111111111"
PROJECT = "proj-web-host-1"
DEVICE = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
FOLDER = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
EPOCH = UUID("dddddddd-dddd-4ddd-8ddd-dddddddddddd")


class _HostRepo:
    def __init__(self, public_key_hex: str, owner: str = OWNER):
        self.public_key_hex = public_key_hex
        self.owner = owner

    def command(self, name: str, **params):
        if name == "host_folder_admit":
            if params["p_actor"] != self.owner or params["p_folder"] != str(FOLDER):
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            return {
                "device_id": str(DEVICE),
                "gateway_instance": GATEWAY_INSTANCE,
                "epoch": str(EPOCH),
            }
        if name == "host_device_key":
            return {"public_key": self.public_key_hex}
        if name == "host_device_catalog":
            if params["p_owner"] != self.owner:
                return []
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
        if name == "host_file_event_record":
            return None
        raise AssertionError(f"unexpected host repo command {name}: {params}")


class _WebHostChannel1Session(asyncssh.SSHServerSession):
    def __init__(self, state: dict):
        self._state = state
        self._chan = None
        self._buf = ""

    def connection_made(self, chan):
        self._chan = chan

    def subsystem_requested(self, subsystem: str) -> bool:
        return subsystem == "puppyone-agent-session"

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
        if op == "capabilities":
            return {
                "id": req_id,
                "result": {
                    "kind": "capabilities",
                    "capabilities": {
                        "machineKind": "cloud",
                        "providers": [
                            {
                                "id": "puppyone-agent",
                                "name": "PuppyOne Agent",
                                "installed": True,
                                "authenticated": True,
                                "models": [{"id": "claude-sonnet-4", "label": "Claude Sonnet 4"}],
                            },
                            {
                                "id": "codex",
                                "name": "Codex",
                                "installed": True,
                                "authenticated": True,
                                "models": [{"id": "gpt-5.3-codex", "label": "GPT-5.3 Codex"}],
                            },
                        ],
                    },
                },
            }
        if op == "list_sessions":
            sessions = []
            seen = set()
            for run in self._state["runs"].values():
                sid = run["sessionId"]
                if sid in seen:
                    continue
                seen.add(sid)
                sessions.append(
                    {
                        "id": sid,
                        "title": run["prompt"][:60],
                        "providerId": run["providerId"],
                        "updatedAt": run["updatedAt"],
                        "createdAt": run["createdAt"],
                    }
                )
            return {"id": req_id, "result": {"kind": "sessions", "sessions": sessions}}
        if op == "submit":
            turn = req["turn"]
            run_num = len(self._state["runs"]) + 1
            run_id = f"run-web-{run_num}"
            session_id = turn.get("sessionId") or f"sess-web-{run_num}"
            prompt = "".join(p.get("text", "") for p in turn.get("parts") or [])
            initial_state = "waiting_approval" if "approve" in prompt.lower() else "running"
            tools = (
                [
                    {
                        "callId": "call-approve-1",
                        "name": "write_file",
                        "input": {"path": "notes.md"},
                        "state": "waiting",
                    }
                ]
                if initial_state == "waiting_approval"
                else []
            )
            run = {
                "id": run_id,
                "sessionId": session_id,
                "requestId": turn["requestId"],
                "providerId": turn.get("providerId") or "puppyone-agent",
                "prompt": prompt,
                "state": initial_state,
                "sequence": 1,
                "assistantText": "Drafting reply",
                "tools": tools,
                "createdAt": "2026-12-10T12:00:00+00:00",
                "updatedAt": "2026-12-10T12:00:01+00:00",
            }
            self._state["runs"][run_id] = run
            self._state["by_request"][turn["requestId"]] = run_id
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        if op == "receipt":
            rid = self._state["by_request"].get(req["request_id"])
            return {
                "id": req_id,
                "result": {"kind": "receipt", "run": self._state["runs"].get(rid) if rid else None},
            }
        if op == "get_runs":
            runs = [
                r for r in self._state["runs"].values() if r["sessionId"] == req["session_id"]
            ]
            return {"id": req_id, "result": {"kind": "runs", "runs": runs}}
        if op == "poll_events":
            after = int(req.get("after_seq") or 0)
            all_events = self._state["events"].get(req["run_id"], [])
            filtered = [e for e in all_events if int(e["seq"]) > after]
            return {"id": req_id, "result": {"kind": "events", "events": filtered}}
        if op == "control":
            run = self._state["runs"][req["run_id"]]
            action = req["action"]
            if action["action"] == "resolve_approval":
                run["state"] = "succeeded" if action["allow"] else "failed"
                if run["tools"]:
                    run["tools"][0]["state"] = "completed" if action["allow"] else "rejected"
                run["assistantText"] = "Approved and finished." if action["allow"] else "Declined."
                run["sequence"] += 1
            elif action["action"] == "stop":
                run["state"] = "stopped"
                run["stopRequested"] = True
                run["sequence"] += 1
            elif action["action"] == "resolve_question":
                run["state"] = "running"
                run["sequence"] += 1
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        return {"id": req_id, "error": {"code": "Unsupported", "message": op, "retryable": False}}


class _SshServer(asyncssh.SSHServer):
    def __init__(self, state: dict):
        self._state = state

    def begin_auth(self, username: str) -> bool:
        return True

    def validate_certificate(self, username: str, cert) -> bool:
        return username == str(FOLDER)

    def session_requested(self):
        return _WebHostChannel1Session(self._state)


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
            lambda: _SshServer(self.state),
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
                finally:
                    device_tunnel_frame(conn, {"type": "tunnel_close", "stream": sid})

            self._streams[sid] = (writer, asyncio.create_task(pump()))
        elif kind == "tunnel_data":
            entry = self._streams.get(frame["stream"])
            if entry:
                entry[0].write(base64.b64decode(frame["data"]))
                await entry[0].drain()
        elif kind == "tunnel_close":
            entry = self._streams.pop(frame["stream"], None)
            if entry:
                entry[0].close()
                entry[1].cancel()

    async def close(self):
        for writer, task in list(self._streams.values()):
            writer.close()
            task.cancel()
        self._streams.clear()
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()


def _build_host_fixture(machine_resolver=None):
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    pub_hex = base64.b64decode(host_key.export_public_key("openssh").decode().split()[1])[-32:].hex()
    repo = _HostRepo(pub_hex)
    gateway = HostGateway(repository=repo)
    state = {"requests": [], "runs": {}, "by_request": {}, "events": {}}
    ws = _DeviceWs(gateway, host_key, authority.public_key(), state)
    gateway.connections[DEVICE] = DeviceConnection(DEVICE, EPOCH, ws, owner=OWNER)
    resolver = machine_resolver or (
        lambda owner, _project, _wake: {
            "state": "running",
            "user_id": owner,
            "host_device_id": str(DEVICE),
        }
    )
    runner = HostAgentRunner(
        machine_resolver=resolver,
        host_repository=repo,
        gateway=gateway,
        authority=authority,
        host_wait_seconds=1.0,
        poll_initial=0.02,
        poll_max=0.05,
    )
    return runner, state, ws


def _make_app(runner: HostAgentRunner, *, user_id: str = OWNER, project_role: str | None = "editor"):
    from src.platform.agent.web_host_router import get_web_host_runner, router as web_host_router
    from src.platform.auth.dependencies import get_current_user
    from src.platform.authorization.dependencies import get_authorization_service

    app = FastAPI()
    app.include_router(web_host_router)
    app.dependency_overrides[get_web_host_runner] = lambda: runner
    app.dependency_overrides[get_current_user] = lambda: CurrentUser(
        user_id=user_id, role="authenticated"
    )
    if project_role is not None:
        authz = authorization_for(PROJECT, role=project_role)
    else:
        from src.platform.authorization.repository import ProjectAuthorizationFacts
        from src.platform.authorization.service import AuthorizationService
        from tests.authorization_fakes import StaticAuthorizationRepository

        authz = AuthorizationService(
            StaticAuthorizationRepository(
                [
                    ProjectAuthorizationFacts(
                        project_id=PROJECT,
                        org_id="org-1",
                        visibility="private",
                        org_role="member",
                        project_role=None,
                        project_member_org_id=None,
                    )
                ]
            )
        )
    app.dependency_overrides[get_authorization_service] = lambda: authz
    return app


def _parse_sse(raw_text: str) -> list[dict]:
    frames = []
    for block in raw_text.split("\n\n"):
        block = block.strip()
        if not block or block.startswith(":"):
            continue
        frame = {}
        data_lines = []
        for line in block.splitlines():
            if line.startswith("id:"):
                frame["id"] = int(line[3:].strip())
            elif line.startswith("event:"):
                frame["event"] = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        if data_lines:
            frame["data"] = json.loads("\n".join(data_lines))
            frames.append(frame)
    return frames


def test_owner_completes_turn_receipt_sessions_approval_and_stop_via_host():
    runner, state, ws = _build_host_fixture()
    app = _make_app(runner, user_id=OWNER, project_role="editor")
    try:
        with TestClient(app) as client:
            # 1. Capabilities
            caps_resp = client.get(f"/api/v1/projects/{PROJECT}/host/capabilities?wake=true")
            assert caps_resp.status_code == 200
            caps_body = caps_resp.json()
            assert caps_body["online"] is True
            provider_ids = [p["id"] for p in caps_body["capabilities"]["providers"]]
            assert "puppyone-agent" in provider_ids
            assert "codex" in provider_ids

            # 2. Submit turn (built-in agent needing approval)
            req_id = str(uuid4())
            submit_resp = client.post(
                f"/api/v1/projects/{PROJECT}/host/turns",
                json={
                    "request_id": req_id,
                    "prompt": "Please approve writing notes.md",
                    "provider_id": "puppyone-agent",
                },
            )
            assert submit_resp.status_code == 200
            run = submit_resp.json()
            assert run["project_id"] == PROJECT
            assert run["request_id"] == req_id
            assert run["state"] == "waiting_approval"
            assert run["tools"][0]["call_id"] == "call-approve-1"

            # 3. Receipt & session listing & session runs
            receipt_resp = client.get(f"/api/v1/projects/{PROJECT}/host/requests/{req_id}")
            assert receipt_resp.status_code == 200
            assert receipt_resp.json()["id"] == run["id"]

            sessions_resp = client.get(f"/api/v1/projects/{PROJECT}/host/sessions?wake=true")
            assert sessions_resp.status_code == 200
            assert any(s["id"] == run["session_id"] for s in sessions_resp.json())

            runs_resp = client.get(
                f"/api/v1/projects/{PROJECT}/host/sessions/{run['session_id']}/runs"
            )
            assert runs_resp.status_code == 200
            assert runs_resp.json()[0]["id"] == run["id"]

            # 4. Approve tool call
            approve_resp = client.post(
                f"/api/v1/projects/{PROJECT}/host/runs/{run['id']}/approvals/call-approve-1",
                json={"decision_id": str(uuid4()), "allow": True},
            )
            assert approve_resp.status_code == 200
            assert approve_resp.json()["state"] == "succeeded"
            assert approve_resp.json()["snapshot"]["text"] == "Approved and finished."

            # 5. Submit CLI turn (codex) and stop it
            cli_submit = client.post(
                f"/api/v1/projects/{PROJECT}/host/turns",
                json={
                    "request_id": str(uuid4()),
                    "prompt": "Refactor module",
                    "provider_id": "codex",
                    "model": "gpt-5.3-codex",
                    "reasoning_effort": "high",
                },
            )
            assert cli_submit.status_code == 200
            cli_run = cli_submit.json()
            assert cli_run["state"] == "running"

            stop_resp = client.post(f"/api/v1/projects/{PROJECT}/host/runs/{cli_run['id']}/stop")
            assert stop_resp.status_code == 200
            assert stop_resp.json()["state"] == "stopped"
    finally:
        asyncio.run(ws.close())


def test_non_owner_is_rejected_with_403():
    # Case A: unauthorized project member (viewer cannot AGENT_RUN; outsider cannot AGENT_READ)
    runner, state, ws = _build_host_fixture()
    try:
        outsider_app = _make_app(runner, user_id=OTHER, project_role=None)
        with TestClient(outsider_app) as client:
            resp = client.get(f"/api/v1/projects/{PROJECT}/host/capabilities")
            assert resp.status_code == 403
            resp2 = client.post(
                f"/api/v1/projects/{PROJECT}/host/turns",
                json={"request_id": str(uuid4()), "prompt": "hi"},
            )
            assert resp2.status_code == 403
            assert state["requests"] == []

        # Case B: cloud computer row owned by another user -> 403 host_not_owner
        mismatched_runner, state2, ws2 = _build_host_fixture(
            machine_resolver=lambda _owner, _project, _wake: {
                "state": "running",
                "user_id": OWNER,
                "host_device_id": str(DEVICE),
            }
        )
        try:
            other_member_app = _make_app(mismatched_runner, user_id=OTHER, project_role="editor")
            with TestClient(other_member_app) as client:
                resp = client.post(
                    f"/api/v1/projects/{PROJECT}/host/turns",
                    json={"request_id": str(uuid4()), "prompt": "steal host"},
                )
                assert resp.status_code == 403
                assert resp.json()["detail"]["code"] == "host_not_owner"
                assert state2["requests"] == []
        finally:
            asyncio.run(ws2.close())
    finally:
        asyncio.run(ws.close())


def test_legacy_cloud_computer_without_host_returns_409():
    runner, _state, ws = _build_host_fixture(
        machine_resolver=lambda owner, _project, _wake: {
            "state": "running",
            "user_id": owner,
            "host_device_id": None,
        }
    )
    app = _make_app(runner, user_id=OWNER, project_role="editor")
    try:
        with TestClient(app) as client:
            resp = client.post(
                f"/api/v1/projects/{PROJECT}/host/turns",
                json={"request_id": str(uuid4()), "prompt": "hello"},
            )
            assert resp.status_code == 409
            assert resp.json()["detail"]["code"] == "cloud_computer_no_host"
    finally:
        asyncio.run(ws.close())


def test_sse_stream_resumes_from_after_cursor_without_drops_or_duplicates():
    runner, state, ws = _build_host_fixture()
    app = _make_app(runner, user_id=OWNER, project_role="editor")
    try:
        with TestClient(app) as client:
            submit = client.post(
                f"/api/v1/projects/{PROJECT}/host/turns",
                json={"request_id": str(uuid4()), "prompt": "Stream hello world"},
            )
            assert submit.status_code == 200
            run = submit.json()
            run_id = run["id"]
            terminal_run = {
                **state["runs"][run_id],
                "state": "succeeded",
                "sequence": 4,
                "assistantText": "Hello world!",
            }
            state["events"][run_id] = [
                {"runId": run_id, "seq": 2, "kind": {"type": "text_delta", "delta": "Hello "}},
                {"runId": run_id, "seq": 3, "kind": {"type": "text_delta", "delta": "world!"}},
                {"runId": run_id, "seq": 4, "kind": {"type": "terminal", "run": terminal_run}},
            ]
            # Full stream from after=1 delivers seq 2, 3, 4 cleanly and closes.
            resp_full = client.get(
                f"/api/v1/projects/{PROJECT}/host/runs/{run_id}/events?after=1&session_id={run['session_id']}"
            )
            assert resp_full.status_code == 200
            assert "text/event-stream" in resp_full.headers["content-type"]
            frames = _parse_sse(resp_full.text)
            assert [f["id"] for f in frames] == [2, 3, 4]
            assert frames[0]["event"] == "text"
            assert frames[0]["data"] == {"delta": "Hello "}
            assert frames[1]["event"] == "text"
            assert frames[1]["data"] == {"delta": "world!"}
            assert frames[2]["event"] == "reset"
            assert frames[2]["data"]["state"] == "succeeded"
            assert frames[2]["data"]["sequence"] == 4

            # Reconnect after seq=2 delivers ONLY seq 3, 4 (no drops, no duplicates!).
            resp_resume = client.get(
                f"/api/v1/projects/{PROJECT}/host/runs/{run_id}/events?after=2&session_id={run['session_id']}"
            )
            assert resp_resume.status_code == 200
            resumed_frames = _parse_sse(resp_resume.text)
            assert [f["id"] for f in resumed_frames] == [3, 4]
            assert resumed_frames[0]["data"] == {"delta": "world!"}
            assert resumed_frames[1]["data"]["state"] == "succeeded"
    finally:
        asyncio.run(ws.close())
