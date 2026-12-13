"""Control-plane Channel 1 client over the device gateway byte tunnel and SSH.

Proves the Cloud control plane talks to a cloud computer's Host through the
exact same end-to-end encrypted SSH + ``puppyone-agent-session`` subsystem
that Desktop and Mobile use: ephemeral Ed25519 client key + short-lived
``HostSshAuthority`` certificate, strict ``device_host_key`` verification,
and owner/device isolation.
"""

from __future__ import annotations

import asyncio
import base64
import json
import socket
from contextlib import suppress
from uuid import UUID

import asyncssh
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import src.platform.hosts.gateway_service as gateway_service
from src.config import settings
from src.platform.hosts.agent_client import (
    AGENT_SESSION_SUBSYSTEM,
    HostAgentClient,
    HostAgentError,
    HostTarget,
    resolve_host_target,
)
from src.platform.hosts.device_requests import OWNER_HEADER
from src.platform.hosts.gateway import GATEWAY_INSTANCE, DeviceConnection, HostGateway
from src.platform.hosts.routing import SECRET_HEADER
from src.platform.hosts.ssh_authority import HostSshAuthority, device_host_key
from src.platform.hosts.tunnel import device_tunnel_frame

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER_OWNER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
DEVICE = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
FOLDER = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
EPOCH = UUID("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")
SECRET = "s" * 40


class FakeHostRepository:
    """Minimal repository serving host_folder_admit, host_device_key, catalog, and audit."""

    def __init__(self, *, owner: str, device: UUID, folder: UUID, public_key_hex: str,
                 agent_capable: bool = True, revoked: bool = False):
        self.owner = owner
        self.device = device
        self.folder = folder
        self.public_key_hex = public_key_hex
        self.agent_capable = agent_capable
        self.revoked = revoked
        self.audits: list[dict] = []

    def command(self, name: str, **params):
        if name == "host_folder_admit":
            if self.revoked or params["p_actor"] != self.owner or params["p_folder"] != str(self.folder):
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            return {
                "device_id": str(self.device),
                "gateway_instance": GATEWAY_INSTANCE,
                "epoch": str(EPOCH),
            }
        if name == "host_file_event_record":
            self.audits.append(params)
            return None
        if name == "host_device_key":
            if self.revoked or params["p_owner"] != self.owner or params["p_device"] != str(self.device):
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            return {"public_key": self.public_key_hex}
        if name == "host_device_catalog":
            if self.revoked or params["p_owner"] != self.owner:
                return []
            caps = ["folder.read", "folder.write", "folder.agent"] if self.agent_capable else ["folder.read"]
            return [
                {
                    "id": str(self.device),
                    "name": "Cloud computer",
                    "online": True,
                    "folders": [
                        {
                            "id": str(self.folder),
                            "name": "workspace",
                            "capabilities": caps,
                        }
                    ],
                }
            ]
        raise AssertionError(f"unexpected command {name}: {params}")


class FakeChannel1Session(asyncssh.SSHServerSession):
    """Fake Host ``puppyone-agent-session`` subsystem speaking WireRequest/WireResponse."""

    def __init__(self, state: dict):
        self._state = state
        self._chan = None
        self._buffer = ""

    def connection_made(self, chan):
        self._chan = chan

    def subsystem_requested(self, subsystem: str) -> bool:
        self._state["subsystems"].append(subsystem)
        return subsystem == AGENT_SESSION_SUBSYSTEM

    def data_received(self, data: str, datatype):
        self._buffer += data
        while "\n" in self._buffer:
            line, self._buffer = self._buffer.split("\n", 1)
            if not line.strip():
                continue
            wire = json.loads(line)
            reply = self._dispatch(wire["id"], wire["request"])
            self._chan.write(json.dumps(reply) + "\n")

    def _dispatch(self, req_id: int, req: dict) -> dict:
        self._state["requests"].append(req)
        op = req["op"]
        if op == "capabilities":
            return {
                "id": req_id,
                "result": {
                    "kind": "capabilities",
                    "capabilities": {
                        "providers": [{"id": "puppyone-agent", "name": "PuppyOne Agent"}],
                    },
                },
            }
        if op == "list_sessions":
            return {
                "id": req_id,
                "result": {
                    "kind": "sessions",
                    "sessions": [{"id": "sess-1", "title": "First", "providerId": "puppyone-agent"}],
                },
            }
        if op == "submit":
            turn = req["turn"]
            run = {
                "id": "run-1",
                "sessionId": turn.get("sessionId") or "sess-1",
                "requestId": turn["requestId"],
                "providerId": turn.get("providerId") or "puppyone-agent",
                "prompt": "".join(p.get("text", "") for p in turn.get("parts") or []),
                "state": "waiting_approval",
                "sequence": 2,
                "assistantText": "Working on it",
                "tools": [
                    {
                        "callId": "call-1",
                        "name": "write",
                        "input": {"path": "README.md"},
                        "state": "waiting",
                    }
                ],
                "createdAt": "2026-12-10T12:00:00+00:00",
                "updatedAt": "2026-12-10T12:00:01+00:00",
            }
            self._state["runs"]["run-1"] = run
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        if op == "receipt":
            run = self._state["runs"].get("run-1")
            return {"id": req_id, "result": {"kind": "receipt", "run": run}}
        if op == "get_runs":
            runs = list(self._state["runs"].values())
            return {"id": req_id, "result": {"kind": "runs", "runs": runs}}
        if op == "poll_events":
            after = req.get("after_seq", 0)
            events = [
                {"runId": "run-1", "seq": 1, "kind": {"type": "text_delta", "delta": "Hello "}},
                {"runId": "run-1", "seq": 2, "kind": {"type": "text_delta", "delta": "world"}},
            ]
            return {
                "id": req_id,
                "result": {"kind": "events", "events": [e for e in events if e["seq"] > after]},
            }
        if op == "control":
            run = self._state["runs"]["run-1"]
            action = req["action"]
            if action["action"] == "resolve_approval":
                run["state"] = "succeeded" if action["allow"] else "failed"
                run["tools"][0]["state"] = "completed" if action["allow"] else "rejected"
                run["assistantText"] = "Approved and done." if action["allow"] else "Denied."
            elif action["action"] == "stop":
                run["state"] = "stopped"
                run["stopRequested"] = True
            return {"id": req_id, "result": {"kind": "run", "run": run}}
        return {
            "id": req_id,
            "error": {"code": "unsupported", "message": f"unknown op {op}", "retryable": False},
        }


class FakeHostSshServer(asyncssh.SSHServer):
    def __init__(self, expected_folder: UUID, state: dict):
        self._expected_folder = str(expected_folder)
        self._state = state

    def begin_auth(self, username: str) -> bool:
        self._state["usernames"].append(username)
        return True

    def validate_public_key(self, username: str, key) -> bool:
        return False

    def validate_certificate(self, username: str, cert) -> bool:
        return username == self._expected_folder

    def session_requested(self):
        return FakeChannel1Session(self._state)


class InMemoryDeviceSocket:
    """Bridges ``DeviceConnection.send`` frames to an in-process fake ``HostSsh``."""

    def __init__(self, gateway: HostGateway, *, device: UUID, folder: UUID,
                 host_key: asyncssh.SSHKey, ca_public_key: str, state: dict):
        self.gateway = gateway
        self.device = device
        self.folder = folder
        self.host_key = host_key
        self.ca_public_key = ca_public_key
        self.state = state
        self._streams: dict[str, tuple[asyncio.StreamWriter, asyncio.Task]] = {}
        self._server = None
        self._port: int | None = None

    async def _ensure_server(self) -> int:
        if self._port is not None:
            return self._port
        authorized = asyncssh.import_authorized_keys(
            f'cert-authority,principals="{self.device}" {self.ca_public_key}\n'
        )
        self._server = await asyncssh.create_server(
            lambda: FakeHostSshServer(self.folder, self.state),
            "127.0.0.1",
            0,
            server_host_keys=[self.host_key],
            authorized_client_keys=authorized,
            encoding="utf-8",
        )
        self._port = self._server.sockets[0].getsockname()[1]
        return self._port

    async def send_json(self, frame: dict):
        conn = self.gateway.connections[self.device]
        kind = frame.get("type")
        if kind == "tunnel_open":
            stream_id = frame["stream"]
            port = await self._ensure_server()
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            device_tunnel_frame(conn, {"type": "tunnel_opened", "stream": stream_id})

            async def pump_from_ssh():
                try:
                    while True:
                        chunk = await reader.read(32768)
                        if not chunk:
                            break
                        device_tunnel_frame(
                            conn,
                            {
                                "type": "tunnel_data",
                                "stream": stream_id,
                                "data": base64.b64encode(chunk).decode("ascii"),
                            },
                        )
                except (OSError, asyncio.CancelledError):
                    pass
                finally:
                    device_tunnel_frame(conn, {"type": "tunnel_close", "stream": stream_id})
                    writer.close()

            task = asyncio.create_task(pump_from_ssh())
            self._streams[stream_id] = (writer, task)
        elif kind == "tunnel_data":
            entry = self._streams.get(frame["stream"])
            if entry is not None:
                writer, _ = entry
                writer.write(base64.b64decode(frame["data"]))
                await writer.drain()
        elif kind == "tunnel_close":
            entry = self._streams.pop(frame["stream"], None)
            if entry is not None:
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
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None
            self._port = None


def _ed25519_pair() -> tuple[asyncssh.SSHKey, str]:
    key = asyncssh.generate_private_key("ssh-ed25519")
    openssh_blob = key.export_public_key("openssh").decode().split()[1]
    raw_bytes = base64.b64decode(openssh_blob)[-32:]
    assert len(raw_bytes) == 32
    return key, raw_bytes.hex()


def _attach_fake_host(*, revoked: bool = False):
    ca_key = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh").decode()
    authority = HostSshAuthority(ca_key)
    host_key, host_pub_hex = _ed25519_pair()
    repo = FakeHostRepository(
        owner=OWNER, device=DEVICE, folder=FOLDER, public_key_hex=host_pub_hex, revoked=revoked
    )
    gateway = HostGateway(repository=repo)
    state = {"usernames": [], "subsystems": [], "requests": [], "runs": {}}
    ws = InMemoryDeviceSocket(
        gateway,
        device=DEVICE,
        folder=FOLDER,
        host_key=host_key,
        ca_public_key=authority.public_key(),
        state=state,
    )
    gateway.connections[DEVICE] = DeviceConnection(DEVICE, EPOCH, ws, owner=OWNER)
    target = HostTarget(
        owner=OWNER,
        device_id=DEVICE,
        folder_id=FOLDER,
        host_key=device_host_key(host_pub_hex),
    )
    return gateway, authority, repo, state, target, ws


@pytest.mark.asyncio
async def test_agent_client_round_trips_channel1_over_gateway_ssh_tunnel():
    gateway, authority, repo, state, target, ws = _attach_fake_host()
    try:
        async with HostAgentClient.connect(target, gateway=gateway, authority=authority) as client:
            caps = await client.capabilities()
            assert caps["providers"][0]["id"] == "puppyone-agent"

            sessions = await client.list_sessions(limit=20)
            assert sessions == [{"id": "sess-1", "title": "First", "providerId": "puppyone-agent"}]

            run = await client.submit(
                request_id="req-1",
                prompt="Write a README",
                provider_id="puppyone-agent",
            )
            assert run["id"] == "run-1"
            assert run["state"] == "waiting_approval"

            events = await client.poll_events("run-1", after_seq=1)
            assert len(events) == 1
            assert events[0]["seq"] == 2
            assert events[0]["kind"]["delta"] == "world"

            approved = await client.resolve_approval("run-1", "call-1", "dec-1", allow=True)
            assert approved["state"] == "succeeded"
            assert approved["assistantText"] == "Approved and done."

            stopped = await client.stop("run-1")
            assert stopped["state"] == "stopped"

            runs = await client.get_runs("sess-1")
            assert len(runs) == 1 and runs[0]["id"] == "run-1"

        assert state["usernames"] == [str(FOLDER)]
        assert state["subsystems"] == [AGENT_SESSION_SUBSYSTEM]
        assert any(a["p_operation"] == "tunnel" and a["p_outcome"] == "intended" for a in repo.audits)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_agent_client_rejects_mismatched_device_host_key():
    gateway, authority, _, state, target, ws = _attach_fake_host()
    _, wrong_pub_hex = _ed25519_pair()
    tampered = HostTarget(
        owner=target.owner,
        device_id=target.device_id,
        folder_id=target.folder_id,
        host_key=device_host_key(wrong_pub_hex),
    )
    try:
        with pytest.raises(HostAgentError) as exc:
            async with HostAgentClient.connect(tampered, gateway=gateway, authority=authority):
                pass
        assert exc.value.code == "host_ssh_failed"
        assert exc.value.retryable is False
        assert isinstance(exc.value.__cause__, asyncssh.HostKeyNotVerifiable)
        assert state["requests"] == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_agent_client_refuses_other_owner_or_revoked_device():
    gateway, authority, _, state, target, ws = _attach_fake_host()
    wrong_owner_target = HostTarget(
        owner=OTHER_OWNER,
        device_id=target.device_id,
        folder_id=target.folder_id,
        host_key=target.host_key,
    )
    try:
        with pytest.raises(HTTPException) as exc:
            async with HostAgentClient.connect(wrong_owner_target, gateway=gateway, authority=authority):
                pass
        assert exc.value.status_code == 403
        assert state["requests"] == []
    finally:
        await ws.close()

    gateway2, authority2, _, state2, target2, ws2 = _attach_fake_host(revoked=True)
    try:
        with pytest.raises(HTTPException) as exc:
            async with HostAgentClient.connect(target2, gateway=gateway2, authority=authority2):
                pass
        assert exc.value.status_code == 403
        assert state2["requests"] == []
    finally:
        await ws2.close()


def test_resolve_host_target_finds_agent_folder_and_rejects_missing_capability():
    _, pub_hex = _ed25519_pair()
    repo = FakeHostRepository(
        owner=OWNER, device=DEVICE, folder=FOLDER, public_key_hex=pub_hex, agent_capable=True
    )
    resolved = resolve_host_target(OWNER, DEVICE, repository=repo)
    assert resolved.device_id == DEVICE
    assert resolved.folder_id == FOLDER
    assert resolved.host_key == device_host_key(pub_hex)

    repo_no_agent = FakeHostRepository(
        owner=OWNER, device=DEVICE, folder=FOLDER, public_key_hex=pub_hex, agent_capable=False
    )
    with pytest.raises(HTTPException) as exc:
        resolve_host_target(OWNER, DEVICE, repository=repo_no_agent)
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "host_agent_folder_unavailable"

    with pytest.raises(HTTPException) as exc:
        resolve_host_target(OTHER_OWNER, DEVICE, repository=repo)
    assert exc.value.status_code == 404


def test_gateway_internal_tunnel_requires_shared_secret_and_owner(monkeypatch):
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", True)
    monkeypatch.setattr(settings, "HOST_GATEWAY_INTERNAL_SECRET", SECRET)

    seen = []

    class FakeTunnels:
        async def run(self, owner, folder, websocket, *, client_device=None):
            seen.append((owner, folder))
            await websocket.send_json({"type": "ready"})
            await websocket.close()
            return None

    class FakeGateway:
        def __init__(self):
            self.connections = {}
            self.tunnels = FakeTunnels()

    monkeypatch.setattr(gateway_service, "_gateway", FakeGateway())
    client = TestClient(gateway_service.app)
    path = f"/internal/hosts/folders/{FOLDER}/tunnel"

    # Missing secret -> rejected
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(path):
            pass

    # Wrong secret -> rejected
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(path, headers={SECRET_HEADER: "wrong", OWNER_HEADER: OWNER}):
            pass

    # Missing owner header -> rejected
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(path, headers={SECRET_HEADER: SECRET}):
            pass

    # Valid internal secret + valid owner -> admitted
    with client.websocket_connect(path, headers={SECRET_HEADER: SECRET, OWNER_HEADER: OWNER}) as sock:
        assert sock.receive_json() == {"type": "ready"}
    assert seen == [(OWNER, FOLDER)]


@pytest.mark.asyncio
async def test_agent_client_waits_for_delayed_host_tunnel_and_succeeds():
    """Host comes online ~120ms after wake: connect(wait_seconds=...) retries and succeeds."""
    gateway, authority, _repo, _state, target, sock = _attach_fake_host()
    saved_conn = gateway.connections.pop(DEVICE)
    try:
        async def bring_online():
            await asyncio.sleep(0.12)
            gateway.connections[DEVICE] = saved_conn

        waker = asyncio.create_task(bring_online())
        async with HostAgentClient.connect(
            target,
            gateway=gateway,
            authority=authority,
            wait_seconds=2.0,
            poll_initial=0.03,
            poll_max=0.08,
        ) as client:
            caps = await client.capabilities()
            assert caps["providers"][0]["id"] == "puppyone-agent"
        await waker
    finally:
        await sock.close()


@pytest.mark.asyncio
async def test_agent_client_times_out_when_host_never_comes_online():
    """If the Host never connects within wait_seconds, connect fails cleanly with host_timeout."""
    gateway, authority, _repo, _state, target, sock = _attach_fake_host()
    gateway.connections.pop(DEVICE)
    try:
        with pytest.raises(HTTPException) as exc:
            async with HostAgentClient.connect(
                target,
                gateway=gateway,
                authority=authority,
                wait_seconds=0.12,
                poll_initial=0.03,
                poll_max=0.05,
            ):
                pass
        assert exc.value.status_code == 503
        assert exc.value.detail["code"] == "cloud_computer_host_timeout"
    finally:
        await sock.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["closed", "silent"])
async def test_a_tunnel_dropped_before_it_is_ready_is_transient(monkeypatch, failure):
    """Just after a new computer's Host enrolls, its device connection is still
    settling and the gateway can drop a tunnel before `ready`. That is a 503 a
    waiting caller retries, not an unhandled 500 (staging acceptance 2026-12-11)."""
    import uuid

    import websockets

    from src.platform.hosts import agent_client

    class _DroppedTunnel:
        async def recv(self):
            if failure == "closed":
                raise websockets.exceptions.ConnectionClosedError(None, None)
            await asyncio.sleep(10)

        async def close(self):
            return None

    async def connect(*_args, **_kwargs):
        return _DroppedTunnel()

    monkeypatch.setattr(websockets, "connect", connect)
    with pytest.raises(HTTPException) as raised:
        async with agent_client._open_ws_tunnel(
            "https://gateway.internal", "secret", OWNER, uuid.uuid4(), 0.05
        ):
            pass
    assert raised.value.status_code == 503
    assert raised.value.detail == {"code": "tunnel_unavailable"}
    assert agent_client._is_transient_connect_error(raised.value)
