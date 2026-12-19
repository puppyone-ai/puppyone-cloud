"""Control-plane Channel 1 client for a cloud computer's PuppyOne Host.

Speaks the exact same protocol as Desktop and Mobile:

1. Admits a byte tunnel to the cloud computer's shared folder through the
   device gateway (in-process ``HostGateway`` or internal WebSocket when
   ``device_gateway`` runs as a dedicated service).
2. Authenticates inside the tunnel over SSH using a fresh ephemeral Ed25519
   key pair and a short-lived ``HostSshAuthority`` user certificate scoped to
   ``(owner, device_id)``, verifying the Host's registered Ed25519 host key
   strictly (``device_host_key``).
3. Opens SSH subsystem ``puppyone-agent-session`` and exchanges numbered
   NDJSON ``WireRequest`` / ``WireResponse`` envelopes.
"""

from __future__ import annotations

import asyncio
import json
import logging
import socket
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from typing import Any
from uuid import UUID

import asyncssh
from fastapi import HTTPException

from src.config import settings

from .device_requests import OWNER_HEADER, get_repository
from .gateway import HostGateway
from .repository import HostRepository
from .routing import SECRET_HEADER
from .ssh_authority import HostSshAuthority, device_host_key, host_ssh_authority

logger = logging.getLogger(__name__)

AGENT_SESSION_SUBSYSTEM = "puppyone-agent-session"
MAX_AGENT_SESSION_LINE_BYTES = 32 * 1024 * 1024
DEFAULT_CONNECT_TIMEOUT = 20.0
DEFAULT_RPC_TIMEOUT = 60.0
DEFAULT_HOST_WAIT_SECONDS = 120.0
DEFAULT_HOST_POLL_INITIAL = 0.25
DEFAULT_HOST_POLL_MAX = 2.0

_TRANSIENT_TUNNEL_CODES = frozenset(
    {
        "device_unavailable",
        "device_offline",
        "tunnel_unavailable",
        "device_gateway_unavailable",
        "folder_unavailable",
    }
)


def _is_transient_connect_error(exc: Exception) -> bool:
    if isinstance(exc, HostAgentError):
        return exc.retryable
    if isinstance(exc, HTTPException) and exc.status_code in (404, 503):
        detail = exc.detail
        code = detail.get("code") if isinstance(detail, dict) else str(detail or "")
        return code in _TRANSIENT_TUNNEL_CODES
    return False


@dataclass(frozen=True)
class HostTarget:
    """Resolved cloud-computer Host endpoint verified for ``owner``."""

    owner: str
    device_id: UUID
    folder_id: UUID
    host_key: str


class HostAgentError(RuntimeError):
    """Structured error returned by Host Channel 1 or the SSH transport."""

    def __init__(self, code: str, message: str, *, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


def resolve_host_target(
    owner: str,
    device_id: UUID | str,
    *,
    repository: HostRepository | None = None,
) -> HostTarget:
    """Resolves the active device host key and its ``folder.agent`` shared folder."""
    repo = repository or get_repository()
    device = device_id if isinstance(device_id, UUID) else UUID(str(device_id))
    try:
        key_record = repo.command("host_device_key", p_owner=owner, p_device=str(device))
    except Exception as exc:
        if getattr(exc, "code", "") == "42501":
            raise HTTPException(404, {"code": "device_unavailable"}) from exc
        raise HTTPException(503, {"code": "device_unavailable"}) from exc

    try:
        devices = repo.command("host_device_catalog", p_owner=owner) or []
    except Exception as exc:
        raise HTTPException(503, {"code": "host_inventory_unavailable"}) from exc

    device_entry = next(
        (item for item in devices if str(item.get("id") or "") == str(device)),
        None,
    )
    if device_entry is None:
        raise HTTPException(404, {"code": "device_unavailable"})

    folders = device_entry.get("folders") or []
    agent_folder = next(
        (
            folder
            for folder in folders
            # The cloud runner must never implicitly choose a personal home.
            if not folder.get("is_home") and "folder.agent" in (folder.get("capabilities") or ())
        ),
        None,
    )
    if agent_folder is None:
        raise HTTPException(409, {"code": "host_agent_folder_unavailable"})

    return HostTarget(
        owner=owner,
        device_id=device,
        folder_id=UUID(str(agent_folder["id"])),
        host_key=device_host_key(key_record["public_key"]),
    )


class _WsTunnelStream:
    """Adapts an internal ``device_gateway`` WebSocket tunnel to read/write bytes."""

    def __init__(self, ws):
        self._ws = ws

    async def read(self) -> bytes:
        from websockets.exceptions import ConnectionClosed

        try:
            frame = await self._ws.recv()
        except ConnectionClosed:
            return b""
        if isinstance(frame, bytes):
            return frame
        return b""

    async def write(self, data: bytes) -> None:
        if data:
            await self._ws.send(data)


@asynccontextmanager
async def _open_ws_tunnel(
    base_url: str,
    secret: str,
    owner: str,
    folder_id: UUID,
    timeout: float,
) -> AsyncIterator[_WsTunnelStream]:
    import websockets

    base = base_url.rstrip("/")
    ws_base = "ws" + base[4:] if base.startswith("http") else base
    url = f"{ws_base}/internal/hosts/folders/{folder_id}/tunnel"
    headers = {SECRET_HEADER: secret, OWNER_HEADER: owner}
    try:
        ws = await websockets.connect(
            url,
            additional_headers=headers,
            open_timeout=timeout,
            ping_interval=None,
            proxy=None,
            max_size=16 * 1024 * 1024,
        )
    except Exception as exc:
        raise HTTPException(503, {"code": "device_gateway_unavailable"}) from exc
    try:
        try:
            raw_ready = await asyncio.wait_for(ws.recv(), timeout=timeout)
            msg = json.loads(raw_ready) if isinstance(raw_ready, str) else None
        except (websockets.exceptions.ConnectionClosed, TimeoutError, ValueError) as exc:
            # The gateway dropped the tunnel before it was ready: the device's
            # connection is (re)settling, e.g. just after a new computer's Host
            # enrolled. Transient, so a waiting caller tries again.
            raise HTTPException(503, {"code": "tunnel_unavailable"}) from exc
        if not isinstance(msg, dict):
            raise HTTPException(503, {"code": "tunnel_unavailable"})
        if msg.get("type") == "error":
            code = msg.get("code") or "tunnel_unavailable"
            status = 403 if code in {"not_allowed", "folder_unavailable"} else 503
            raise HTTPException(status, {"code": code})
        if msg.get("type") != "ready":
            raise HTTPException(503, {"code": "tunnel_unavailable"})
        yield _WsTunnelStream(ws)
    finally:
        with suppress(Exception):
            await ws.close()


class HostAgentClient:
    """Async Channel 1 (``puppyone-agent-session``) RPC client over SSH."""

    def __init__(self, process: asyncssh.SSHClientProcess, *, rpc_timeout: float = DEFAULT_RPC_TIMEOUT):
        self._process = process
        self._rpc_timeout = rpc_timeout
        self._next_id = 0
        self._lock = asyncio.Lock()

    @classmethod
    @asynccontextmanager
    async def connect(
        cls,
        target: HostTarget,
        *,
        gateway: HostGateway | None = None,
        authority: HostSshAuthority | None = None,
        internal_url: str | None = None,
        internal_secret: str | None = None,
        connect_timeout: float = DEFAULT_CONNECT_TIMEOUT,
        rpc_timeout: float = DEFAULT_RPC_TIMEOUT,
        wait_seconds: float = 0.0,
        poll_initial: float = DEFAULT_HOST_POLL_INITIAL,
        poll_max: float = DEFAULT_HOST_POLL_MAX,
    ) -> AsyncIterator[HostAgentClient]:
        auth = authority or host_ssh_authority()
        url = settings.HOST_GATEWAY_INTERNAL_URL if internal_url is None else internal_url
        secret = settings.HOST_GATEWAY_INTERNAL_SECRET if internal_secret is None else internal_secret
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.0, wait_seconds)
        delay = max(0.01, poll_initial)

        while True:
            ephemeral = asyncssh.generate_private_key("ssh-ed25519")
            pub_openssh = ephemeral.export_public_key("openssh").decode().strip()
            issued = auth.issue(target.owner, target.device_id, pub_openssh)
            cert = asyncssh.import_certificate(issued["certificate"])
            known_hosts = asyncssh.import_known_hosts(f"* {target.host_key}\n")

            if gateway is not None:
                tunnel_cm = gateway.tunnels.open_stream(target.owner, target.folder_id)
            elif url:
                tunnel_cm = _open_ws_tunnel(
                    url, secret, target.owner, target.folder_id, connect_timeout
                )
            else:
                from .router import get_gateway

                tunnel_cm = get_gateway().tunnels.open_stream(target.owner, target.folder_id)

            stream = None
            conn: asyncssh.SSHClientConnection | None = None
            process: asyncssh.SSHClientProcess | None = None
            pumps: list[asyncio.Task] = []
            ssh_sock: socket.socket | None = None
            bridge_sock: socket.socket | None = None

            try:
                stream = await tunnel_cm.__aenter__()
                ssh_sock, bridge_sock = socket.socketpair()
                ssh_sock.setblocking(False)
                bridge_sock.setblocking(False)

                async def pump_from_tunnel(st=stream, bs=bridge_sock):
                    try:
                        while True:
                            chunk = await st.read()
                            if not chunk:
                                break
                            await loop.sock_sendall(bs, chunk)
                    except (OSError, asyncio.CancelledError):
                        pass
                    finally:
                        with suppress(OSError):
                            bs.shutdown(socket.SHUT_WR)

                async def pump_to_tunnel(st=stream, bs=bridge_sock):
                    try:
                        while True:
                            chunk = await loop.sock_recv(bs, 32768)
                            if not chunk:
                                break
                            await st.write(chunk)
                    except (OSError, ConnectionResetError, asyncio.CancelledError):
                        pass

                pumps = [
                    asyncio.create_task(pump_from_tunnel()),
                    asyncio.create_task(pump_to_tunnel()),
                ]
                try:
                    remaining_connect = connect_timeout
                    if wait_seconds > 0:
                        remaining_connect = min(connect_timeout, max(0.5, deadline - loop.time()))
                    conn = await asyncio.wait_for(
                        asyncssh.connect(
                            host=str(target.device_id),
                            port=22,
                            sock=ssh_sock,
                            username=str(target.folder_id),
                            client_keys=[(ephemeral, cert)],
                            known_hosts=known_hosts,
                            preferred_auth="publickey",
                            agent_path=None,
                            config=None,
                        ),
                        timeout=remaining_connect,
                    )
                    process = await asyncio.wait_for(
                        conn.create_process(
                            subsystem=AGENT_SESSION_SUBSYSTEM,
                            encoding="utf-8",
                        ),
                        timeout=remaining_connect,
                    )
                except HTTPException:
                    raise
                except Exception as exc:
                    raise HostAgentError(
                        "host_ssh_failed",
                        f"Could not open Host Channel 1 session: {type(exc).__name__}",
                        retryable=not isinstance(
                            exc, (asyncssh.HostKeyNotVerifiable, asyncssh.PermissionDenied)
                        ),
                    ) from exc
            except Exception as exc:
                # Tear down any partially opened transport before retrying or raising.
                if process is not None:
                    with suppress(Exception):
                        process.close()
                if conn is not None:
                    with suppress(Exception):
                        conn.close()
                        await asyncio.wait_for(conn.wait_closed(), timeout=2.0)
                elif ssh_sock is not None:
                    with suppress(OSError):
                        ssh_sock.close()
                for task in pumps:
                    task.cancel()
                if pumps:
                    await asyncio.gather(*pumps, return_exceptions=True)
                if bridge_sock is not None:
                    with suppress(OSError):
                        bridge_sock.close()
                if stream is not None:
                    with suppress(Exception):
                        await tunnel_cm.__aexit__(type(exc), exc, exc.__traceback__)

                if wait_seconds > 0 and _is_transient_connect_error(exc):
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        raise HTTPException(
                            503,
                            {
                                "code": "cloud_computer_host_timeout",
                                "stage": "connection",
                                "message": "Cloud computer Host did not come online in time.",
                            },
                        ) from exc
                    await asyncio.sleep(min(delay, remaining))
                    delay = min(delay * 1.5, max(delay, poll_max))
                    continue
                raise

            # Connected! Yield the live client and clean up on exit.
            try:
                yield cls(process, rpc_timeout=rpc_timeout)
            finally:
                if process is not None:
                    with suppress(Exception):
                        process.close()
                if conn is not None:
                    with suppress(Exception):
                        conn.close()
                        await asyncio.wait_for(conn.wait_closed(), timeout=2.0)
                for task in pumps:
                    task.cancel()
                if pumps:
                    await asyncio.gather(*pumps, return_exceptions=True)
                if bridge_sock is not None:
                    with suppress(OSError):
                        bridge_sock.close()
                with suppress(Exception):
                    await tunnel_cm.__aexit__(None, None, None)
            return

    async def _rpc(self, request: dict[str, Any], expected_kind: str) -> dict[str, Any]:
        async with self._lock:
            self._next_id += 1
            req_id = self._next_id
            payload = json.dumps({"id": req_id, "request": request}, ensure_ascii=False) + "\n"
            if len(payload.encode("utf-8")) > MAX_AGENT_SESSION_LINE_BYTES:
                raise HostAgentError("payload_too_large", "Channel 1 request exceeds frame limit.")
            try:
                async with asyncio.timeout(self._rpc_timeout):
                    self._process.stdin.write(payload)
                    await self._process.stdin.drain()
                    line = await self._process.stdout.readline()
            except TimeoutError as exc:
                raise HostAgentError(
                    "Timeout", "Host Channel 1 request timed out.", retryable=True
                ) from exc
            except (OSError, asyncssh.Error) as exc:
                raise HostAgentError(
                    "Disconnected", "Host Channel 1 transport closed.", retryable=True
                ) from exc
            if not line:
                raise HostAgentError("Disconnected", "Host Channel 1 closed before replying.", retryable=True)
            if len(line.encode("utf-8")) > MAX_AGENT_SESSION_LINE_BYTES:
                raise HostAgentError("ProtocolError", "Host Channel 1 response exceeded frame limit.")
            try:
                wire = json.loads(line)
            except ValueError as exc:
                raise HostAgentError("ProtocolError", "Invalid Channel 1 response.") from exc
            if not isinstance(wire, dict) or wire.get("id") != req_id:
                raise HostAgentError("ProtocolError", "Host Channel 1 response id mismatch.")
            if wire.get("error"):
                err = wire["error"]
                if not isinstance(err, dict):
                    raise HostAgentError("ProtocolError", "Invalid Channel 1 error response.")
                raise HostAgentError(
                    str(err.get("code") or "internal"),
                    str(err.get("message") or "Host Channel 1 error"),
                    retryable=bool(err.get("retryable")),
                )
            result = wire.get("result") or {}
            if not isinstance(result, dict):
                raise HostAgentError("ProtocolError", "Invalid Channel 1 response payload.")
            if result.get("kind") != expected_kind:
                raise HostAgentError(
                    "ProtocolError",
                    f"Unexpected Channel 1 response kind {result.get('kind')!r} (expected {expected_kind!r})",
                )
            return result

    async def capabilities(
        self, *, catalog: str | None = None, refresh: bool = False, runtime_id: str | None = None
    ) -> dict[str, Any]:
        request: dict[str, Any] = {"op": "capabilities"}
        if catalog is not None:
            request["catalog"] = catalog
        if refresh:
            request["refresh"] = True
        if runtime_id:
            request["runtime_id"] = runtime_id
        res = await self._rpc(request, "capabilities")
        return res["capabilities"]

    async def list_sessions(self, *, limit: int = 50, include_archived: bool = False) -> list[dict[str, Any]]:
        request: dict[str, Any] = {"op": "list_sessions", "limit": limit}
        if include_archived:
            request["include_archived"] = True
        res = await self._rpc(request, "sessions")
        return res["sessions"]

    async def get_session_runs(self, session_id: str) -> dict[str, Any]:
        """New Hosts also attest the session identity, even when there are no runs."""
        return await self._rpc({"op": "get_runs", "session_id": session_id}, "runs")

    async def get_runs(self, session_id: str) -> list[dict[str, Any]]:
        return (await self.get_session_runs(session_id))["runs"]

    async def submit(
        self,
        *,
        request_id: str,
        prompt: str,
        session_id: str | None = None,
        provider_id: str | None = "puppyone-agent",
        model_id: str | None = None,
        effort: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        parts: list[dict[str, Any]] = []
        if prompt:
            parts.append({"type": "text", "text": prompt})
        for att in attachments or ():
            parts.append(
                {
                    "type": "attachment",
                    "kind": att.get("kind") or "image",
                    "name": att["name"],
                    "mimeType": att.get("mimeType") or att.get("mime_type") or "image/png",
                    "dataBase64": att.get("dataBase64") or att.get("data_base64") or "",
                }
            )
        turn: dict[str, Any] = {"requestId": str(request_id), "parts": parts}
        if session_id:
            turn["sessionId"] = str(session_id)
        if provider_id:
            turn["providerId"] = provider_id
        if model_id:
            turn["modelId"] = model_id
        if effort:
            turn["effort"] = effort
        res = await self._rpc({"op": "submit", "turn": turn}, "run")
        run = res.get("run")
        if not isinstance(run, dict) or not run.get("id"):
            raise HostAgentError("ProtocolError", "Missing Channel 1 submit receipt.")
        if (run.get("requestId") or run.get("request_id") or request_id) != request_id:
            raise HostAgentError("ProtocolError", "Mismatched Channel 1 submit receipt.")
        return run

    async def receipt(self, request_id: str) -> dict[str, Any] | None:
        res = await self._rpc({"op": "receipt", "request_id": str(request_id)}, "receipt")
        return res.get("run")

    async def poll_events(self, run_id: str, *, after_seq: int = 0) -> list[dict[str, Any]]:
        res = await self._rpc({"op": "poll_events", "run_id": run_id, "after_seq": int(after_seq)}, "events")
        return res["events"]

    async def control(self, run_id: str, action: dict[str, Any]) -> dict[str, Any]:
        res = await self._rpc({"op": "control", "run_id": run_id, "action": action}, "run")
        return res["run"]

    async def stop(self, run_id: str) -> dict[str, Any]:
        return await self.control(run_id, {"action": "stop"})

    async def resolve_approval(
        self,
        run_id: str,
        call_id: str,
        decision_id: str,
        *,
        allow: bool,
        decision: str | None = None,
    ) -> dict[str, Any]:
        action: dict[str, Any] = {
            "action": "resolve_approval",
            "call_id": call_id,
            "decision_id": str(decision_id),
            "allow": bool(allow),
        }
        if decision is not None:
            action["decision"] = decision
        return await self.control(run_id, action)

    async def steer(self, run_id: str, text: str) -> dict[str, Any]:
        return await self.control(run_id, {"action": "steer", "text": text})

    async def resolve_question(
        self,
        run_id: str,
        request_id: str,
        *,
        answers: list[dict[str, Any]] | None = None,
        answer: str | None = None,
        rejected: bool = False,
    ) -> dict[str, Any]:
        if answer is not None and answers is None and not rejected:
            return await self.control(
                run_id,
                {"action": "answer_question", "request_id": str(request_id), "answer": answer},
            )
        return await self.control(
            run_id,
            {
                "action": "resolve_question",
                "request_id": str(request_id),
                "answers": list(answers or ()),
                "rejected": bool(rejected),
            },
        )
