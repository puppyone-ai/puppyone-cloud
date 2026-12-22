"""Unit tests for the owner-only web cloud-computer Host proxy (step 17c)."""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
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
    def __init__(self, public_key_hex: str, owner: str = OWNER, state: dict | None = None):
        self.public_key_hex = public_key_hex
        self.owner = owner
        self.state = state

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
        if name == "host_chat_record_sessions_list":
            if params["p_owner"] != self.owner or params["p_device"] != str(DEVICE):
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            runs = (self.state or {}).get("runs") or {}
            sessions = []
            seen = set()
            for run in runs.values():
                sid = run["sessionId"]
                if sid in seen:
                    continue
                seen.add(sid)
                sessions.append(
                    {
                        "id": sid,
                        "workspace_root": "/workspace",
                        "provider_id": run["providerId"],
                        "provider_session_id": None,
                        "title": run["prompt"][:60],
                        "title_source": "provisional",
                        "model": None,
                        "selection": {},
                        "sandboxed": False,
                        "source_scope_id": None,
                        "last_state": run["state"],
                        "last_sequence": int(run.get("sequence") or 0),
                        "created_at": run["createdAt"],
                        "updated_at": run["updatedAt"],
                        "archived_at": None,
                        "deleted_at": None,
                    }
                )
            return sessions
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
            self._state.setdefault('controls', []).append(action)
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
        return {"id": req_id, "error": {"code": "unsupported", "message": op, "retryable": False}}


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
    state = {"requests": [], "runs": {}, "by_request": {}, "events": {}}
    repo = _HostRepo(pub_hex, state=state)
    gateway = HostGateway(repository=repo)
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

            sessions_resp = client.get(f"/api/v1/projects/{PROJECT}/host/sessions")
            assert sessions_resp.status_code == 200
            assert any(s["id"] == run["session_id"] for s in sessions_resp.json()["sessions"])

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


@pytest.mark.parametrize('resource,key', [('approvals', 'call_id'), ('questions', 'request_id')])
def test_opaque_interaction_id_reaches_host_intact(resource, key):
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner, user_id=OWNER, project_role='editor')) as client:
            base = f'/api/v1/projects/{PROJECT}/host'
            receipt = client.post(f'{base}/turns', json={
                'request_id': str(uuid4()), 'prompt': 'approve review',
            }).json()
            rid = receipt['id']
            state['runs'][rid]['tools'][0]['callId'] = 'call/1#check'
            body = {'decision_id': str(uuid4()), 'allow': False} if key == 'call_id' else {'rejected': True}
            path = f'{base}/runs/{rid}/{resource}/'
            response = client.post(path + 'call%2F1%23check', json=body)
            assert response.status_code == 200
            assert client.post(path, json=body).status_code == 404
            assert [action[key] for action in state['controls']] == ['call/1#check']
    finally:
        asyncio.run(ws.close())


@pytest.mark.parametrize('channel', ['snapshot', 'events'])
def test_explicit_session_is_a_boundary_not_a_hint(channel):
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner, user_id=OWNER, project_role='editor')) as client:
            base = f'/api/v1/projects/{PROJECT}/host'
            run = client.post(f'{base}/turns', json={
                'request_id': str(uuid4()), 'prompt': 'Only in A',
            }).json()
            rid = run['id']
            state['events'][rid] = [{'runId': rid, 'seq': 2, 'kind': {
                'type': 'terminal', 'run': {**state['runs'][rid], 'state': 'succeeded'},
            }}]
            path = f'{base}/runs/{rid}'
            if channel == 'snapshot':
                assert client.get(f'{path}?session_id=other').status_code == 404
                assert client.get(path).json()['id'] == rid  # legacy unscoped lookup
            else:
                response = client.get(f'{path}/events?session_id=other')
                assert not _parse_sse(response.text)
    finally:
        asyncio.run(ws.close())


@pytest.mark.parametrize('final', ['stopped', 'failed', 'outcome_unknown', 'conflict', 'succeeded'])
def test_sse_does_not_forward_a_late_event_after_terminal(final):
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner, user_id=OWNER, project_role='editor')) as client:
            base = f'/api/v1/projects/{PROJECT}/host'
            run = client.post(f'{base}/turns', json={
                'request_id': str(uuid4()), 'prompt': 'finish first',
            }).json()
            rid = run['id']
            terminal = {**state['runs'][rid], 'state': final, 'sequence': 4}
            def delta(seq, text):
                return {'runId': rid, 'seq': seq, 'kind': {'type': 'text_delta', 'delta': text}}

            state['events'][rid] = [
                delta(2, 'first'), delta(2, 'duplicate'), delta(3, 'second'),
                {'runId': rid, 'seq': 4, 'kind': {'type': 'terminal', 'run': terminal}},
                delta(5, 'late'),
            ]
            frames = _parse_sse(client.get(f'{base}/runs/{rid}/events?after=1').text)
            assert [f['id'] for f in frames] == [2, 3, 4]
            assert [f['data']['delta'] for f in frames[:2]] == ['first', 'second']
            assert frames[-1]['data']['state'] == final
    finally:
        asyncio.run(ws.close())


def test_sse_uses_the_final_host_result_when_a_failed_reset_precedes_it():
    root = Path(__file__).resolve().parents[5]
    replies = json.loads((root / "contracts/host-agent-session-v2.json").read_text())["responses"]
    runner, state, ws = _build_host_fixture()
    try:
        run = replies["run"]["result"]["run"]
        state["runs"][run["id"]] = run
        events = replies["events_snapshots"]["result"]["events"]
        state["events"][run["id"]] = events
        path = f"/api/v1/projects/{PROJECT}/host/runs/{run['id']}/events"
        with TestClient(_make_app(runner)) as client:
            response = client.get(path, params={"after": 1, "session_id": run["sessionId"]})
            frames = _parse_sse(response.text)
            final = events[-1]["kind"]["run"]
            assert [frame["id"] for frame in frames] == [final["sequence"]]
            assert frames[0]["data"]["state"] == final["state"]
            assert frames[0]["data"]["snapshot"]["text"] == final["assistantText"]
    finally:
        asyncio.run(ws.close())


def test_live_read_routes_never_open_a_sleeping_computer():
    wakes = []

    def asleep(owner, _project, wake):
        wakes.append(wake)
        return {"state": "paused", "user_id": owner, "host_device_id": str(DEVICE)}

    runner = HostAgentRunner(machine_resolver=asleep)
    with TestClient(_make_app(runner)) as client:
        base = f"/api/v1/projects/{PROJECT}/host"
        for suffix in ("/sessions/s/runs?include_session=true", "/requests/req", "/runs/r?session_id=s", "/runs/r/events"):
            assert client.get(base + suffix).status_code == 409
        response = client.get(base + "/capabilities?catalog=detailed")
        assert response.json()["online"] is False
    assert wakes == [False] * 5


def test_old_host_restore_matches_the_exact_session_listing_only_when_requested():
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner)) as client:
            base = f"/api/v1/projects/{PROJECT}/host"
            for provider in ("puppyone-agent", "codex"):
                receipt = client.post(f"{base}/turns", json={
                    "request_id": str(uuid4()), "prompt": "read", "provider_id": provider,
                }).json()
            path = f"{base}/sessions/{receipt['session_id']}/runs"
            assert isinstance(client.get(path).json(), list)
            assert state["requests"][-1]["op"] == "get_runs"
            restored = client.get(path + "?include_session=true").json()
            assert restored["session"]["provider_id"] == "codex"
            assert state["requests"][-1] == {"op": "list_sessions", "limit": 0, "include_archived": True}
    finally:
        asyncio.run(ws.close())


def test_capabilities_forward_catalog_and_scoped_refresh_without_combining_them():
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner)) as client:
            path = f"/api/v1/projects/{PROJECT}/host/capabilities"
            for query in ({"catalog": "detailed"}, {"runtime_id": "github-copilot", "refresh": True}):
                assert client.get(path, params=query).json()["online"] is True
                assert state["requests"][-1] == {"op": "capabilities", **query}
            assert client.get(path + "?catalog=detailed&runtime_id=codex").status_code == 422
            assert client.get(path + "?runtime_id=bad%20name").status_code == 422
    finally:
        asyncio.run(ws.close())


def test_host_projection_keeps_reply_boundaries_offsets_questions_errors_and_artifact_revisions():
    from src.platform.agent.host_runner import durable_run_to_web_run

    run = {"id": "r", "sessionId": "s", "state": "running", "assistantText": "你😄", "replyPhase": "completed",
           "tools": [{"callId": "t", "textOffset": 7}], "questions": [{"requestId": "old"}]}
    artifact = {"id": "one", "source": {"type": "workspace_path", "relative_path": "report.html"}}
    events = [
        {"type": "questions_updated", "questions": []},
        {"type": "artifact_published", "artifact": artifact},
        {"type": "artifact_published", "artifact": {**artifact, "contentRevision": "new"}},
        {"type": "state_changed", "state": "failed", "error_code": "auth", "error_message": "Please sign in"},
    ]
    result = durable_run_to_web_run(run, project_id=PROJECT, owner_user_id=OWNER, events=[
        {"runId": "r", "seq": idx, "kind": kind} for idx, kind in enumerate(events, 1)
    ])
    assert result["snapshot"] == {"text": "你😄", "reply_phase": "completed", "code": "auth", "error_message": "Please sign in"}
    assert result["tools"][0]["text_offset"] == 7
    assert result["questions"] == []
    assert result["artifacts"] == [{**artifact, "contentRevision": "new"}]
    assert result["provider_id"] == ""


def test_ade_browser_fixture_is_the_actual_host_proxy_stream():
    """Rust's pinned request stream -> real ASGI proxy -> Vitest's exact input bytes."""
    root = Path(__file__).resolve().parents[5]
    replies = json.loads((root / 'contracts/host-agent-session-v2.json').read_text())['responses']
    fixture = json.loads((root / 'frontend/tests/agent/host-stream.generated.json').read_text())
    runner, state, ws = _build_host_fixture()
    try:
        run = replies['run']['result']['run']
        state['runs'][run['id']] = run
        path = f"/api/v1/projects/{PROJECT}/host/runs/{run['id']}"
        with TestClient(_make_app(runner)) as client:
            assert client.get(path).json() == fixture['start']
            state['events'][run['id']] = replies['events_stream']['result']['events']
            response = client.get(f"{path}/events?after=0&session_id={run['sessionId']}")
            assert response.text == ''.join(fixture['sse'])
            frames = {frame['id']: frame['data'] for frame in _parse_sse(response.text)}
            assert frames[6]['questions'][0]['requestId'] == 'q-1'
            assert frames[7]['artifacts'][0]['source']['relative_path'] == 'report.html'
    finally:
        asyncio.run(ws.close())


@pytest.mark.parametrize('bad', ['foreign-run', 'foreign-reset', 'foreign-session'])
def test_sse_rejects_foreign_events_before_they_advance_the_cursor(bad):
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner)) as client:
            base = f'/api/v1/projects/{PROJECT}/host'
            receipt = client.post(f'{base}/turns', json={'request_id': str(uuid4()), 'prompt': 'read'}).json()
            rid = receipt['id']
            run = state['runs'][rid]
            foreign = {'runId': 'foreign', 'seq': 2, 'kind': {'type': 'text_delta', 'delta': 'foreign'}}
            if bad != 'foreign-run':
                field = 'sessionId' if bad == 'foreign-session' else 'id'
                foreign = {'runId': rid, 'seq': 2, 'kind': {'type': 'reset', 'run': {**run, field: 'foreign'}}}
            state['events'][rid] = [foreign,
                {'runId': rid, 'seq': 2, 'kind': {'type': 'text_delta', 'delta': 'right'}},
                {'runId': rid, 'seq': 3, 'kind': {'type': 'terminal', 'run': {**run, 'state': 'succeeded'}}},
            ]
            frames = _parse_sse(client.get(f"{base}/runs/{rid}/events?after=1&session_id={run['sessionId']}").text)
            assert frames[0]['data'] == {'delta': 'right'}
            assert [f['id'] for f in frames] == [2, 3]
    finally:
        asyncio.run(ws.close())


@pytest.mark.parametrize('phase', ['running', 'succeeded'])
def test_sse_never_relabels_a_newer_snapshot_as_an_older_frame(phase):
    runner, state, ws = _build_host_fixture()
    try:
        with TestClient(_make_app(runner)) as client:
            base = f'/api/v1/projects/{PROJECT}/host'
            receipt = client.post(f'{base}/turns', json={'request_id': str(uuid4()), 'prompt': 'resume'}).json()
            rid = receipt['id']
            run = state['runs'][rid]
            run.update(sequence=3, state=phase, assistantText='already here')
            state['events'][rid] = [
                {'runId': rid, 'seq': 2, 'kind': {'type': 'state_changed', 'state': 'running'}},
                {'runId': rid, 'seq': 3, 'kind': {'type': 'text_delta', 'delta': 'already here'}},
                {'runId': rid, 'seq': 4, 'kind': {'type': 'state_changed', 'state': 'succeeded'}},
            ]
            frames = _parse_sse(client.get(f"{base}/runs/{rid}/events?after=1&session_id={run['sessionId']}").text)
            assert [f['id'] for f in frames] == ([3] if phase == 'succeeded' else [3, 4])
            assert frames[-1]['data']['snapshot']['text'] == 'already here'
            assert frames[-1]['data']['state'] == 'succeeded'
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


class _ChatRecordRepo(_HostRepo):
    """Extends _HostRepo with in-memory host_chat_record_* tables and revocation support."""

    def __init__(self, public_key_hex: str, owner: str = OWNER, *, active: bool = True):
        super().__init__(public_key_hex, owner=owner)
        self.active = active
        self.chat_sessions: dict[str, dict] = {}
        self.chat_events: dict[str, list[dict]] = {}

    def seed_chat_session(self, session_id: str, **overrides) -> dict:
        row = {
            "id": session_id,
            "workspace_root": "/workspace",
            "provider_id": "puppyone-agent",
            "provider_session_id": None,
            "title": "Sleeping computer session",
            "title_source": "auto",
            "model": "claude-sonnet-4",
            "selection": {},
            "sandboxed": False,
            "source_scope_id": None,
            "last_state": "completed",
            "last_sequence": 0,
            "created_at": "2026-12-10T10:00:00Z",
            "updated_at": "2026-12-10T10:01:00Z",
            "archived_at": None,
            "deleted_at": None,
        }
        row.update(overrides)
        self.chat_sessions[session_id] = row
        self.chat_events.setdefault(session_id, [])
        return row

    def append_chat_event(self, session_id: str, event: dict) -> None:
        self.chat_events.setdefault(session_id, []).append(event)
        sess = self.chat_sessions[session_id]
        seq = int(event["sequence"])
        if seq > int(sess["last_sequence"]):
            sess["last_sequence"] = seq

    def _check_active(self, p_owner: str, p_device: str) -> None:
        if not self.active or str(p_owner) != self.owner or str(p_device) != str(DEVICE):
            err = RuntimeError("host_access_denied")
            err.code = "42501"
            raise err

    def command(self, name: str, **params):
        if name == "host_device_key":
            self._check_active(params["p_owner"], params["p_device"])
            return {"public_key": self.public_key_hex, "revision": 1}
        if name == "host_chat_record_sessions_list":
            self._check_active(params["p_owner"], params["p_device"])
            rows = [
                dict(s)
                for s in self.chat_sessions.values()
                if (params.get("p_include_deleted") or s.get("deleted_at") is None)
                and (params.get("p_include_archived") or s.get("archived_at") is None)
                and (
                    not (params.get("p_workspace_root") or "")
                    or s.get("workspace_root") == params["p_workspace_root"]
                )
                and (
                    params.get("p_provider_id") is None
                    or s.get("provider_id") == params["p_provider_id"]
                )
            ]
            rows.sort(key=lambda r: (r["updated_at"], r["id"]), reverse=True)
            offset = max(int(params.get("p_offset") or 0), 0)
            limit = params.get("p_limit")
            return rows[offset:] if limit is None else rows[offset : offset + int(limit)]
        if name == "host_chat_record_events_after":
            self._check_active(params["p_owner"], params["p_device"])
            row = self.chat_sessions.get(params["p_session_id"])
            if row is None or row.get("deleted_at") is not None:
                return None
            root = params.get("p_workspace_root") or ""
            if root and row.get("workspace_root") != root:
                return None
            evs = sorted(
                self.chat_events.get(params["p_session_id"], []),
                key=lambda e: int(e["sequence"]),
            )
            return {"session": dict(row), "events": [dict(e) for e in evs if e["sequence"] > params["p_after"]]}
        return super().command(name, **params)


def test_sleeping_cloud_computer_reads_sessions_and_events_with_zero_wake():
    """Step 17g: sleeping computer + offline Host still serves sessions & events with open_calls == 0."""
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    pub_hex = base64.b64decode(host_key.export_public_key("openssh").decode().split()[1])[-32:].hex()
    repo = _ChatRecordRepo(pub_hex)
    repo.seed_chat_session("sess-sleep-1", title="Before nap", provider_id="puppyone-agent")
    repo.append_chat_event(
        "sess-sleep-1",
        {
            "sequence": 1,
            "schema_version": 1,
            "kind": "turn.started",
            "turn_id": "t1",
            "item_id": None,
            "emitted_at": "2026-12-10T10:00:01Z",
            "envelope": {"type": "turn.started", "payload": {"prompt": "Remember me"}},
        },
    )
    repo.append_chat_event(
        "sess-sleep-1",
        {
            "sequence": 2,
            "schema_version": 1,
            "kind": "assistant.completed",
            "turn_id": "t1",
            "item_id": "i1",
            "emitted_at": "2026-12-10T10:00:05Z",
            "envelope": {"type": "assistant.completed", "payload": {"text": "Always."}},
        },
    )
    # Note: gateway has NO active device connection (computer is asleep!).
    gateway = HostGateway(repository=repo)
    open_calls: list[tuple[str, str]] = []

    def sleeping_resolver(owner: str, project: str, wake: bool):
        if wake:
            open_calls.append((owner, project))
        return {
            "state": "paused",
            "user_id": OWNER,
            "host_device_id": str(DEVICE),
        }

    runner = HostAgentRunner(
        machine_resolver=sleeping_resolver,
        host_repository=repo,
        gateway=gateway,
        authority=authority,
        host_wait_seconds=0.1,
    )
    app = _make_app(runner, user_id=OWNER, project_role="editor")
    with TestClient(app) as client:
        # 1. List sessions while asleep -> 200 {"sessions": [...]}, 0 wakes
        s_resp = client.get(f"/api/v1/projects/{PROJECT}/host/sessions")
        assert s_resp.status_code == 200, s_resp.text
        body = s_resp.json()
        assert "sessions" in body
        assert len(body["sessions"]) == 1
        row = body["sessions"][0]
        assert row["id"] == "sess-sleep-1"
        assert row["title"] == "Before nap"
        assert row["provider_id"] == "puppyone-agent"
        assert row["archived"] is False
        assert row["updated_at"] == "2026-12-10T10:01:00Z"
        assert open_calls == []

        # 2. Read events from after=0 while asleep -> 200, 0 wakes
        e_resp = client.get(
            f"/api/v1/projects/{PROJECT}/host/sessions/sess-sleep-1/events?after=0"
        )
        assert e_resp.status_code == 200, e_resp.text
        ebody = e_resp.json()
        assert ebody["session"]["id"] == "sess-sleep-1"
        assert [e["sequence"] for e in ebody["events"]] == [1, 2]
        assert ebody["last_sequence"] == 2
        assert open_calls == []

        # 3. Host appends seq 3, 4; client resumes with after=2 -> only 3, 4, 0 wakes
        repo.append_chat_event(
            "sess-sleep-1",
            {
                "sequence": 3,
                "schema_version": 1,
                "kind": "assistant.delta",
                "turn_id": "t2",
                "item_id": "i2",
                "emitted_at": "2026-12-10T10:02:00Z",
                "envelope": {"type": "assistant.delta", "payload": {"delta": "More"}},
            },
        )
        repo.append_chat_event(
            "sess-sleep-1",
            {
                "sequence": 4,
                "schema_version": 1,
                "kind": "turn.completed",
                "turn_id": "t2",
                "item_id": None,
                "emitted_at": "2026-12-10T10:02:01Z",
                "envelope": {"type": "turn.completed", "payload": {"status": "completed"}},
            },
        )
        e_inc = client.get(
            f"/api/v1/projects/{PROJECT}/host/sessions/sess-sleep-1/events?after=2"
        )
        assert e_inc.status_code == 200
        assert [e["sequence"] for e in e_inc.json()["events"]] == [3, 4]
        assert e_inc.json()["last_sequence"] == 4
        assert open_calls == []

        # 4. Unknown session -> 404, 0 wakes
        assert (
            client.get(
                f"/api/v1/projects/{PROJECT}/host/sessions/unknown-session/events"
            ).status_code
            == 404
        )
        assert open_calls == []


def test_project_chat_history_rejects_non_owner_revoked_and_handles_no_host():
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    pub_hex = base64.b64decode(host_key.export_public_key("openssh").decode().split()[1])[-32:].hex()
    repo = _ChatRecordRepo(pub_hex)
    repo.seed_chat_session("sess-1", title="Owner only")
    gateway = HostGateway(repository=repo)
    open_calls: list[bool] = []

    def resolver(owner: str, project: str, wake: bool):
        if wake:
            open_calls.append(True)
        return {"state": "paused", "user_id": OWNER, "host_device_id": str(DEVICE)}

    runner = HostAgentRunner(
        machine_resolver=resolver,
        host_repository=repo,
        gateway=gateway,
        authority=authority,
    )

    # Non-owner member (mismatched machine owner) -> 403 on both endpoints
    other_app = _make_app(runner, user_id=OTHER, project_role="editor")
    with TestClient(other_app) as client:
        assert client.get(f"/api/v1/projects/{PROJECT}/host/sessions").status_code == 403
        assert (
            client.get(f"/api/v1/projects/{PROJECT}/host/sessions/sess-1/events").status_code
            == 403
        )
        assert open_calls == []

    # Revoked device -> 403 on both endpoints
    repo.active = False
    owner_app = _make_app(runner, user_id=OWNER, project_role="editor")
    with TestClient(owner_app) as client:
        assert client.get(f"/api/v1/projects/{PROJECT}/host/sessions").status_code == 403
        assert (
            client.get(f"/api/v1/projects/{PROJECT}/host/sessions/sess-1/events").status_code
            == 403
        )
        assert open_calls == []

    # Cloud computer with no host_device_id -> /sessions returns {"sessions": []}, /events returns 409
    no_host_runner = HostAgentRunner(
        machine_resolver=lambda owner, _project, wake: (
            open_calls.append(True) if wake else None,
            {"state": "paused", "user_id": owner, "host_device_id": None},
        )[1],
        host_repository=repo,
        gateway=gateway,
        authority=authority,
    )
    no_host_app = _make_app(no_host_runner, user_id=OWNER, project_role="editor")
    with TestClient(no_host_app) as client:
        s_resp = client.get(f"/api/v1/projects/{PROJECT}/host/sessions")
        assert s_resp.status_code == 200
        assert s_resp.json() == {"sessions": []}
        e_resp = client.get(f"/api/v1/projects/{PROJECT}/host/sessions/sess-1/events")
        assert e_resp.status_code == 409
        assert e_resp.json()["detail"]["code"] == "cloud_computer_no_host"
        assert open_calls == []

