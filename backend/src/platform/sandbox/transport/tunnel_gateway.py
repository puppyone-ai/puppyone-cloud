"""Cloud Computer inbound reverse-tunnel gateway (D6 & D7).

Reuses the single-owner WebSocket multiplexing, heartbeat, backpressure-isolated
stream queuing, and revocation mechanics of `platform/hosts/`, while staying
100% isolated from `hosts` database tables, routes, and user device lists.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import logging
import time
from collections.abc import Sequence
from contextlib import AsyncExitStack, suppress
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol
from uuid import UUID, uuid4

from src.infra.execution.runner import run_blocking

from .boot_claim import reserve_boot
from .tunnel_auth import (
    DEFAULT_TOKEN_TTL_SECONDS,
    RECONNECT_TOKEN_TTL_SECONDS,
    TOKEN_PURPOSE_BOOT,
    TOKEN_PURPOSE_RECONNECT,
    TOKEN_PURPOSE_SESSION,
    ComputerTunnelClaims,
    ComputerValidator,
    TunnelCredentialError,
    default_workbench_validator,
    is_credential_revoked,
    issue_computer_tunnel_token,
    revoke_computer_credentials,
    verify_computer_tunnel_token,
)

logger = logging.getLogger(__name__)

SUPPORTED_PROTOCOLS = frozenset({1})
MAX_STREAMS_PER_COMPUTER = 64
MAX_CHUNK = 64 * 1024
MAX_QUEUED_BYTES = 16 * 1024 * 1024
OPEN_TIMEOUT = 15.0
HELLO_TIMEOUT = 10.0
DEFAULT_HEARTBEAT_TIMEOUT = 35.0
DEFAULT_IDLE_TIMEOUT = 300.0
DEFAULT_VALIDATION_CACHE_SECONDS = 60.0

LiveValidationState = Literal["valid", "revoked", "unavailable"]
LIVE_VALID: LiveValidationState = "valid"
LIVE_REVOKED: LiveValidationState = "revoked"
LIVE_UNAVAILABLE: LiveValidationState = "unavailable"

CLOSE_REPLACED = 4001
CLOSE_INVALID = 4003
CLOSE_REVOKED = 4004
CLOSE_UNSUPPORTED = 4005
CLOSE_IDLE = 4008

ALLOWED_STREAM_KINDS = frozenset({"channel", "service", "stream"})


class TunnelWebSocket(Protocol):
    """Framework-agnostic ASGI WebSocket interface so `platform/sandbox` never imports FastAPI."""

    async def accept(self) -> None: ...
    async def receive_json(self) -> Any: ...
    async def send_json(self, data: Any) -> None: ...
    async def close(self, code: int = 1000) -> None: ...


def _is_ws_disconnect(exc: BaseException) -> bool:
    return type(exc).__name__ == "WebSocketDisconnect"


async def _close_ws(websocket: TunnelWebSocket, code: int) -> None:
    with suppress(Exception):
        await websocket.close(code=code)


@dataclass
class MultiplexedStream:
    """One logical control channel, service channel, or raw byte stream over a computer socket."""

    stream_id: str
    connection: ComputerConnection
    kind: str
    opened: asyncio.Future[str | None]
    queue: asyncio.Queue[bytes | None] = field(default_factory=asyncio.Queue)
    queued: int = 0
    closed: bool = False
    ended_by_computer: bool = False
    _leftover: bytes = b""

    def deliver(self, data: bytes | None) -> None:
        if self.closed:
            return
        if data is None:
            self.closed = True
            self.queue.put_nowait(None)
            return
        self.queued += len(data)
        if self.queued > MAX_QUEUED_BYTES:
            # Drop only the slow stream, never the computer WebSocket.
            self.closed = True
            self.queue.put_nowait(None)
            return
        self.queue.put_nowait(data)

    async def read(self, limit: int = 65536) -> bytes:
        if self._leftover:
            chunk, self._leftover = self._leftover[:limit], self._leftover[limit:]
            return chunk
        data = await self.queue.get()
        if data is None:
            return b""
        self.queued = max(0, self.queued - len(data))
        if len(data) > limit:
            self._leftover = data[limit:]
            return data[:limit]
        return data

    async def write(self, data: bytes) -> None:
        if self.closed or self.connection.closed:
            raise ConnectionError("Computer reverse-tunnel stream is closed")
        self.connection.touch_activity()
        for start in range(0, len(data), MAX_CHUNK):
            if self.closed or self.connection.closed:
                raise ConnectionError("Computer reverse-tunnel stream closed during write")
            encoded = base64.b64encode(data[start : start + MAX_CHUNK]).decode("ascii")
            await self.connection.send(
                {"type": "stream_data", "stream": self.stream_id, "data": encoded}
            )

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.queue.put_nowait(None)
        self.connection.streams.pop(self.stream_id, None)
        self.connection.touch_activity()
        if not self.connection.closed and not self.ended_by_computer:
            with suppress(Exception):
                await self.connection.send({"type": "stream_close", "stream": self.stream_id})


@dataclass
class ComputerConnection:
    workbench_id: str
    generation: str
    epoch: str
    platform: str
    websocket: TunnelWebSocket
    claims: ComputerTunnelClaims
    auth_purpose: str = TOKEN_PURPOSE_SESSION
    pending_boot_claims: ComputerTunnelClaims | None = None
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    streams: dict[str, MultiplexedStream] = field(default_factory=dict)
    closed: bool = False
    last_activity: float = field(default_factory=time.monotonic)
    last_validated_at: float = field(default_factory=time.monotonic)

    @property
    def key(self) -> tuple[str, str]:
        return (self.workbench_id, self.generation)

    def touch_activity(self) -> None:
        self.last_activity = time.monotonic()

    async def send(self, frame: dict[str, Any]) -> None:
        async with self.send_lock:
            await self.websocket.send_json(frame)


def _parse_hello(frame: Any) -> dict[str, Any] | None:
    if not isinstance(frame, dict) or frame.get("type") != "hello":
        raise ValueError("Invalid hello frame")
    protocol = frame.get("protocol")
    if (
        isinstance(protocol, bool)
        or not isinstance(protocol, int)
        or protocol not in SUPPORTED_PROTOCOLS
    ):
        return None
    token = frame.get("token")
    epoch = frame.get("epoch")
    platform = frame.get("platform", "linux")
    if not isinstance(token, str) or not token or len(token) > 2048:
        raise ValueError("Invalid tunnel credential")
    if not isinstance(epoch, str):
        raise ValueError("Invalid epoch")
    epoch_norm = str(UUID(epoch))
    if not isinstance(platform, str) or platform.strip().lower() not in {
        "linux",
        "windows",
        "macos",
    }:
        raise ValueError("Invalid platform")
    return {
        "protocol": protocol,
        "token": token,
        "epoch": epoch_norm,
        "platform": platform.strip().lower(),
    }


def _route_stream_frame(connection: ComputerConnection, message: dict[str, Any]) -> bool:
    kind = message.get("type")
    if kind not in {"stream_opened", "stream_refused", "stream_data", "stream_close"}:
        return False
    stream_id = message.get("stream")
    stream = connection.streams.get(stream_id) if isinstance(stream_id, str) else None
    if stream is None:
        return True  # Late frame for an already ended stream.
    connection.touch_activity()
    if kind == "stream_opened":
        if not stream.opened.done():
            stream.opened.set_result(None)
    elif kind == "stream_refused":
        stream.ended_by_computer = True
        reason = str(message.get("error") or "stream_refused")[:128]
        if not stream.opened.done():
            stream.opened.set_result(reason)
        stream.deliver(None)
    elif kind == "stream_data":
        data = message.get("data")
        try:
            raw = (
                base64.b64decode(data, validate=True)
                if isinstance(data, str) and len(data) <= 2 * MAX_CHUNK
                else None
            )
        except (ValueError, binascii.Error):
            raw = None
        if raw is None:
            raise ValueError("Invalid stream_data frame")
        stream.deliver(raw)
    else:
        stream.ended_by_computer = True
        if not stream.opened.done():
            stream.opened.set_result("stream_closed")
        stream.deliver(None)
    return True


def _end_all_streams(connection: ComputerConnection) -> None:
    for stream in list(connection.streams.values()):
        stream.ended_by_computer = True
        if not stream.opened.done():
            stream.opened.set_result("computer_disconnected")
        stream.deliver(None)
    connection.streams.clear()


class ComputerTunnelGateway:
    """Single-process owner of Cloud Computer outbound reverse-tunnel WebSockets."""

    def __init__(
        self,
        *,
        validator: ComputerValidator | None = default_workbench_validator,
        heartbeat_timeout: float = DEFAULT_HEARTBEAT_TIMEOUT,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        token_ttl_seconds: int = DEFAULT_TOKEN_TTL_SECONDS,
        reconnect_ttl_seconds: int = RECONNECT_TOKEN_TTL_SECONDS,
        validation_cache_seconds: float = DEFAULT_VALIDATION_CACHE_SECONDS,
        secret: str | None = None,
    ):
        self.validator = validator
        self.heartbeat_timeout = float(heartbeat_timeout)
        self.idle_timeout = float(idle_timeout)
        self.token_ttl_seconds = int(token_ttl_seconds)
        self.reconnect_ttl_seconds = int(reconnect_ttl_seconds)
        self.validation_cache_seconds = max(0.0, float(validation_cache_seconds))
        self.secret = secret
        self.connections: dict[tuple[str, str], ComputerConnection] = {}
        self._waiters: dict[tuple[str, str], list[asyncio.Future[ComputerConnection]]] = {}

    def _notify_connected(self, connection: ComputerConnection) -> None:
        waiters = self._waiters.pop(connection.key, [])
        for fut in waiters:
            if not fut.done():
                fut.set_result(connection)

    async def _validate_live(self, claims: ComputerTunnelClaims) -> LiveValidationState:
        """Tri-state live check (N1): distinguishes confirmed revocation from transient DB outages."""
        if is_credential_revoked(claims.workbench_id, claims.generation):
            return LIVE_REVOKED
        if self.validator is None:
            return LIVE_VALID
        try:
            active = bool(
                await run_blocking(self.validator, claims.workbench_id, claims.generation)
            )
        except Exception as exc:
            logger.warning(
                "computer_tunnel_live_validation_unavailable",
                extra={
                    "workbench_id": claims.workbench_id,
                    "generation": claims.generation,
                    "error": type(exc).__name__,
                },
            )
            return LIVE_UNAVAILABLE
        return LIVE_VALID if active else LIVE_REVOKED

    async def connected(self, websocket: TunnelWebSocket) -> None:
        await websocket.accept()
        connection: ComputerConnection | None = None
        reservations = AsyncExitStack()
        try:
            raw_hello = await asyncio.wait_for(websocket.receive_json(), HELLO_TIMEOUT)
            hello = _parse_hello(raw_hello)
            if hello is None:
                await _close_ws(websocket, CLOSE_UNSUPPORTED)
                return
            try:
                claims = await run_blocking(
                    verify_computer_tunnel_token,
                    hello["token"],
                    secret=self.secret,
                    validator=self.validator,
                )
            except TunnelCredentialError as exc:
                # Never log the raw token value; log only code + reason.
                logger.warning("computer_tunnel_auth_rejected", extra={"code": exc.code})
                await _close_ws(
                    websocket,
                    CLOSE_REVOKED if exc.code == "computer_revoked" else CLOSE_INVALID,
                )
                return

            exchanged_token: str | None = None
            reconnect_token: str | None = None
            reconnect_claims: ComputerTunnelClaims | None = None
            pending_boot_claims: ComputerTunnelClaims | None = None
            active_claims = claims
            if claims.purpose == TOKEN_PURPOSE_BOOT:
                # Defer single-use boot consumption until the client sends its first
                # heartbeat (confirming `ready` + reconnect credential receipt, S6).
                commit_boot = await reservations.enter_async_context(reserve_boot(claims))
                pending_boot_claims = claims
                exchanged_token, active_claims = issue_computer_tunnel_token(
                    claims.workbench_id,
                    claims.generation,
                    ttl_seconds=self.token_ttl_seconds,
                    purpose=TOKEN_PURPOSE_SESSION,
                    secret=self.secret,
                )
                reconnect_token, reconnect_claims = issue_computer_tunnel_token(
                    claims.workbench_id,
                    claims.generation,
                    ttl_seconds=self.reconnect_ttl_seconds,
                    purpose=TOKEN_PURPOSE_RECONNECT,
                    secret=self.secret,
                )
            elif claims.purpose == TOKEN_PURPOSE_RECONNECT:
                exchanged_token, active_claims = issue_computer_tunnel_token(
                    claims.workbench_id,
                    claims.generation,
                    ttl_seconds=self.token_ttl_seconds,
                    purpose=TOKEN_PURPOSE_SESSION,
                    secret=self.secret,
                )
                # Refresh the generation reconnect credential on every reconnect (Q1):
                # keeps active computers rolling forward past 365d and picks up key rotations.
                reconnect_token, reconnect_claims = issue_computer_tunnel_token(
                    claims.workbench_id,
                    claims.generation,
                    ttl_seconds=self.reconnect_ttl_seconds,
                    purpose=TOKEN_PURPOSE_RECONNECT,
                    secret=self.secret,
                )

            connection = ComputerConnection(
                workbench_id=active_claims.workbench_id,
                generation=active_claims.generation,
                epoch=hello["epoch"],
                platform=hello["platform"],
                websocket=websocket,
                claims=active_claims,
                auth_purpose=claims.purpose,
                pending_boot_claims=pending_boot_claims,
            )
            previous = self.connections.get(connection.key)
            self.connections[connection.key] = connection
            if previous is not None:
                previous.closed = True
                _end_all_streams(previous)
                await _close_ws(previous.websocket, CLOSE_REPLACED)

            ready_frame: dict[str, Any] = {
                "type": "ready",
                "epoch": connection.epoch,
                "heartbeat_interval_s": max(1.0, min(10.0, self.heartbeat_timeout / 3.0)),
                "idle_timeout_s": self.idle_timeout,
                "token_expires_at": active_claims.expires_at,
                "token_purpose": active_claims.purpose,
            }
            if exchanged_token is not None:
                ready_frame["token"] = exchanged_token
            if reconnect_token is not None and reconnect_claims is not None:
                ready_frame["reconnect_token"] = reconnect_token
                ready_frame["reconnect_expires_at"] = reconnect_claims.expires_at
            await connection.send(ready_frame)
            self._notify_connected(connection)
            logger.info(
                "computer_tunnel_connected",
                extra={
                    "workbench_id": connection.workbench_id,
                    "generation": connection.generation,
                    "platform": connection.platform,
                    "auth_purpose": claims.purpose,
                    "token_id": active_claims.token_id,
                    "token_exchanged": exchanged_token is not None,
                    "reconnect_credential_issued": reconnect_token is not None,
                },
            )

            while True:
                now = time.monotonic()
                idle_remaining = (
                    self.idle_timeout - (now - connection.last_activity)
                    if not connection.streams
                    else self.heartbeat_timeout
                )
                if not connection.streams and idle_remaining <= 0:
                    await _close_ws(websocket, CLOSE_IDLE)
                    return
                wait_for = min(self.heartbeat_timeout, max(0.05, idle_remaining))
                try:
                    message = await asyncio.wait_for(websocket.receive_json(), wait_for)
                except TimeoutError:
                    if not connection.streams and (
                        time.monotonic() - connection.last_activity >= self.idle_timeout
                    ):
                        await _close_ws(websocket, CLOSE_IDLE)
                        return
                    if time.monotonic() - connection.last_activity >= self.heartbeat_timeout:
                        await _close_ws(websocket, CLOSE_IDLE)
                        return
                    continue

                if not isinstance(message, dict):
                    raise ValueError("Invalid computer frame")
                kind = message.get("type")
                if kind == "heartbeat":
                    if set(message) != {"type"}:
                        raise ValueError("Invalid heartbeat frame")
                    if connection.pending_boot_claims is not None:
                        if not commit_boot():
                            raise ValueError("Boot already redeemed")
                        connection.pending_boot_claims = None
                    if is_credential_revoked(connection.workbench_id, connection.generation):
                        await _close_ws(websocket, CLOSE_REVOKED)
                        return
                    if time.time() > connection.claims.expires_at + 5:
                        # Session token expired (e.g. missed renewals during DB outage):
                        # close with 4003 (retryable) rather than 4004 so client reconnects
                        # using its generation-bound reconnect credential (N1 + N3).
                        await _close_ws(websocket, CLOSE_INVALID)
                        return
                    if (
                        time.monotonic() - connection.last_validated_at
                        >= self.validation_cache_seconds
                    ):
                        state = await self._validate_live(connection.claims)
                        if state == LIVE_REVOKED:
                            await _close_ws(websocket, CLOSE_REVOKED)
                            return
                        if state == LIVE_VALID:
                            connection.last_validated_at = time.monotonic()
                        # LIVE_UNAVAILABLE: keep the live tunnel open and log warning (N1).
                    await connection.send({"type": "heartbeat_ack"})
                elif kind == "renew_token":
                    if connection.pending_boot_claims is not None:
                        if not commit_boot():
                            raise ValueError("Boot already redeemed")
                        connection.pending_boot_claims = None
                    state = await self._validate_live(connection.claims)
                    if state == LIVE_REVOKED:
                        await _close_ws(websocket, CLOSE_REVOKED)
                        return
                    if state == LIVE_UNAVAILABLE:
                        # Transient DB error: do NOT send 4004 or disconnect the live computer (N1).
                        await connection.send(
                            {
                                "type": "token_renew_deferred",
                                "reason": "validation_unavailable",
                            }
                        )
                        continue
                    connection.last_validated_at = time.monotonic()
                    new_token, new_claims = issue_computer_tunnel_token(
                        connection.workbench_id,
                        connection.generation,
                        ttl_seconds=self.token_ttl_seconds,
                        purpose=TOKEN_PURPOSE_SESSION,
                        secret=self.secret,
                    )
                    connection.claims = new_claims
                    await connection.send(
                        {
                            "type": "token_renewed",
                            "token": new_token,
                            "expires_at": new_claims.expires_at,
                        }
                    )
                elif _route_stream_frame(connection, message):
                    pass
                else:
                    raise ValueError("Invalid computer frame")
        except asyncio.CancelledError:
            await _close_ws(websocket, 1012)
        except Exception as exc:
            if not _is_ws_disconnect(exc):
                await _close_ws(websocket, CLOSE_INVALID)
        finally:
            with suppress(Exception):
                await reservations.aclose()
            if connection is not None:
                connection.closed = True
                if self.connections.get(connection.key) is connection:
                    del self.connections[connection.key]
                _end_all_streams(connection)
                logger.info(
                    "computer_tunnel_disconnected",
                    extra={
                        "workbench_id": connection.workbench_id,
                        "generation": connection.generation,
                    },
                )

    def get_connection(self, workbench_id: str, generation: str) -> ComputerConnection | None:
        conn = self.connections.get((workbench_id, generation))
        if conn is not None and not conn.closed:
            return conn
        return None

    async def wait_for_connection(
        self, workbench_id: str, generation: str, *, timeout: float = 15.0
    ) -> ComputerConnection:
        key = (workbench_id, generation)
        existing = self.get_connection(workbench_id, generation)
        if existing is not None:
            return existing
        fut: asyncio.Future[ComputerConnection] = asyncio.get_running_loop().create_future()
        self._waiters.setdefault(key, []).append(fut)
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            waiters = self._waiters.get(key)
            if waiters and fut in waiters:
                waiters.remove(fut)
                if not waiters:
                    self._waiters.pop(key, None)

    async def open_stream(
        self,
        workbench_id: str,
        generation: str,
        *,
        kind: str,
        command: Sequence[str],
        service: str | None = None,
        connect_timeout: float = 15.0,
        open_timeout: float = OPEN_TIMEOUT,
    ) -> MultiplexedStream:
        if kind not in ALLOWED_STREAM_KINDS:
            raise ValueError(f"Unsupported tunnel stream kind: {kind!r}")
        connection = await self.wait_for_connection(
            workbench_id, generation, timeout=connect_timeout
        )
        if len(connection.streams) >= MAX_STREAMS_PER_COMPUTER:
            raise RuntimeError("Computer reverse-tunnel stream limit reached")

        stream_id = str(uuid4())
        stream = MultiplexedStream(
            stream_id=stream_id,
            connection=connection,
            kind=kind,
            opened=asyncio.get_running_loop().create_future(),
        )
        connection.streams[stream_id] = stream
        connection.touch_activity()
        try:
            payload: dict[str, Any] = {
                "type": "stream_open",
                "stream": stream_id,
                "kind": kind,
                "command": [str(arg) for arg in command],
            }
            if service is not None:
                payload["service"] = service
            await connection.send(payload)
            refused = await asyncio.wait_for(stream.opened, open_timeout)
            if refused:
                raise ConnectionError(f"Computer refused reverse-tunnel stream: {refused}")
            return stream
        except Exception:
            await stream.close()
            raise

    async def disconnect(self, workbench_id: str, generation: str | None = None) -> int:
        """Close active reverse-tunnel socket(s) for a computer without mutating compute."""
        targets = [
            conn
            for (wid, gen), conn in list(self.connections.items())
            if wid == workbench_id and (generation is None or gen == generation)
        ]
        for conn in targets:
            conn.closed = True
            self.connections.pop(conn.key, None)
            _end_all_streams(conn)
            await _close_ws(conn.websocket, CLOSE_REVOKED)
        return len(targets)

    async def close_all(self, *, code: int = 1012) -> int:
        """Gracefully close all active computer sockets on gateway shutdown (1012 = Service Restart)."""
        targets = list(self.connections.values())
        self.connections.clear()
        for conn in targets:
            conn.closed = True
            _end_all_streams(conn)
            await _close_ws(conn.websocket, code)
        return len(targets)

    async def revoke(self, workbench_id: str, generation: str | None = None) -> int:
        """Revoke credentials AND kick any connected reverse-tunnel socket immediately."""
        revoke_computer_credentials(workbench_id, generation)
        return await self.disconnect(workbench_id, generation)


_DEFAULT_GATEWAY: ComputerTunnelGateway | None = None


def get_computer_tunnel_gateway() -> ComputerTunnelGateway:
    global _DEFAULT_GATEWAY
    if _DEFAULT_GATEWAY is None:
        _DEFAULT_GATEWAY = ComputerTunnelGateway()
    return _DEFAULT_GATEWAY


def set_computer_tunnel_gateway(gateway: ComputerTunnelGateway | None) -> None:
    global _DEFAULT_GATEWAY
    _DEFAULT_GATEWAY = gateway
