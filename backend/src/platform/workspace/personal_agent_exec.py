"""Authenticated WebSocket bridge to a member's Personal Agent VM thin `execd`.

Mirrors `screen.py`'s single-use HMAC ticket + subprotocol pattern so clients
never place session JWTs in WebSocket URLs or logs:
1. Authenticated client requests `POST .../personal-agent/exec/ticket`.
2. Control Plane enforces `ProjectAction.AGENT_RUN` + `row.user_id == user`,
   verifies `thin_executor == 1` (self-healing stale VM images once in place),
   and issues a 60-second single-use ticket.
3. Client connects to `WS .../personal-agent/exec/stream` presenting
   `Sec-WebSocket-Protocol: puppyone.agent-exec.v1, puppyone.agent-exec.ticket.<ticket>`.
4. Control Plane enforces an upstream primitive & CLI binary allowlist, pumps
   NDJSON frames bidirectionally over `open_stream(host, "agent_exec")`, and
   refreshes `repository.activity` every 60 seconds while connected.
"""

from __future__ import annotations

import asyncio
import base64
import codecs
import hashlib
import hmac
import json
import logging
import secrets
import time
from contextlib import suppress

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.shared_types.grants import ProjectAction
from src.utils.request_context import request_id_var

from .errors import WorkspaceError
from .execution.workbench_host import WorkbenchChannel
from .execution.worker_port import WorkerDisconnected, WorkerLost

logger = logging.getLogger(__name__)

_ENDINGS = (WorkspaceError, WorkerDisconnected, ConnectionError)

AUDIENCE = "personal-agent-exec"
SUBPROTOCOL = "puppyone.agent-exec.v1"
TICKET_PREFIX = "puppyone.agent-exec.ticket."
TICKET_SECONDS = 60
HEARTBEAT_SECONDS = 60
READ_LIMIT = 256 * 1024
MAX_UPSTREAM_FRAME_BYTES = 1024 * 1024

ALLOWED_UPSTREAM_TYPES = frozenset(
    {
        "proc.spawn",
        "proc.attach",
        "proc.stdin",
        "proc.stop",
        "fs.stat_non_empty",
        "loopback.replay",
        "ping",
    }
)

# Control-Plane binary allowlist: desktop/web clients can only launch vetted
# agent CLIs or the on-demand package installer inside their own UID 1000 VM.
ALLOWED_AGENT_BINARIES = frozenset(
    {
        "claude",
        "codex",
        "opencode",
        "pi",
        "cursor-agent",
        "agent",
        "workbuddy",
        "hermes",
        "npm",
    }
)


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64d(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


class PersonalAgentExecTickets:
    """Single-use HMAC tickets keyed apart from JWTs and screen tickets."""

    def __init__(self, secret: str | None = None, clock=time.time):
        secret = secret if secret is not None else settings.JWT_SECRET
        if not secret:
            raise RuntimeError("JWT_SECRET is required to sign personal agent exec tickets")
        self._key = hmac.new(secret.encode(), AUDIENCE.encode(), hashlib.sha256).digest()
        self._clock = clock
        self._used: dict[str, float] = {}

    def _sign(self, payload: str) -> str:
        return _b64e(hmac.new(self._key, payload.encode(), hashlib.sha256).digest())

    def issue(self, row: dict, *, user: str) -> tuple[str, int]:
        expires = int(self._clock()) + TICKET_SECONDS
        claims = {
            "aud": AUDIENCE,
            "sub": user,
            "project": row["project_id"],
            "workbench": row["id"],
            "generation": row["generation"],
            "exp": expires,
            "nonce": secrets.token_urlsafe(16),
        }
        payload = _b64e(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
        return f"{payload}.{self._sign(payload)}", expires

    def redeem(self, token: str, project: str) -> dict:
        try:
            payload, signature = token.split(".", 1)
            if not hmac.compare_digest(signature, self._sign(payload)):
                raise ValueError
            claims = json.loads(_b64d(payload))
        except (ValueError, TypeError, json.JSONDecodeError):
            raise PermissionError("personal_agent_exec_ticket_invalid") from None
        now = self._clock()
        self._used = {nonce: exp for nonce, exp in self._used.items() if exp > now}
        if (
            claims.get("aud") != AUDIENCE
            or claims.get("project") != project
            or not isinstance(claims.get("exp"), int)
            or claims["exp"] <= now
            or claims.get("nonce") in self._used
        ):
            raise PermissionError("personal_agent_exec_ticket_invalid")
        self._used[claims["nonce"]] = claims["exp"]
        return claims


def exec_ticket_from_protocols(header: str) -> str | None:
    for raw in (header or "").split(","):
        value = raw.strip()
        if value.startswith(TICKET_PREFIX):
            return value[len(TICKET_PREFIX) :]
    return None


def validate_upstream_frame(raw_text: str) -> tuple[bytes | None, dict | None]:
    """Validate one client->execd NDJSON frame at the Control Plane boundary.

    Returns `(encoded_ndjson_bytes, None)` on success, or `(None, error_frame)`
    when a frame violates the primitive or binary allowlist policy.
    """
    if len(raw_text.encode("utf-8", errors="ignore")) > MAX_UPSTREAM_FRAME_BYTES:
        return None, {
            "type": "error",
            "code": "frame_too_large",
            "message": "Upstream exec frame exceeds 1 MiB limit",
        }
    try:
        frame = json.loads(raw_text)
    except json.JSONDecodeError:
        return None, {
            "type": "error",
            "code": "invalid_json",
            "message": "Upstream exec frame must be valid JSON",
        }
    if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
        return None, {
            "type": "error",
            "code": "invalid_frame",
            "message": "Upstream exec frame must be a JSON object with string type",
        }
    req_id = frame.get("req_id") if isinstance(frame.get("req_id"), str) else None
    op = frame["type"]
    if op not in ALLOWED_UPSTREAM_TYPES:
        err = {
            "type": "error",
            "code": "unsupported_operation",
            "message": f"Disallowed exec operation: {op}",
        }
        if req_id:
            err["req_id"] = req_id
        return None, err

    if op == "proc.spawn":
        binary = frame.get("binary")
        if not isinstance(binary, str) or binary not in ALLOWED_AGENT_BINARIES:
            err = {
                "type": "error",
                "code": "binary_not_allowed",
                "message": f"Binary is not allowlisted for Personal Agent VM execution: {binary}",
            }
            if req_id:
                err["req_id"] = req_id
            return None, err

    encoded = (json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8")
    return encoded, None


class PersonalAgentExecBridge:
    """Ticket issuance and authenticated WebSocket<->SSH bridge for `execd`."""

    def __init__(self, service, *, tickets: PersonalAgentExecTickets | None = None):
        self.service = service
        self.tickets = tickets or PersonalAgentExecTickets()

    async def _admitted_row(self, user: str, project: str) -> tuple[dict, dict]:
        context_result = await run_blocking(
            self.service.context, user, project, ProjectAction.AGENT_RUN
        )
        context = context_result[0] if isinstance(context_result, tuple) and context_result else {}
        row = await run_blocking(self.service.repository.personal_agent_get, user, project)
        if row is None:
            raise WorkspaceError(
                409, {"code": "personal_agent_not_provisioned", "stage": "exec_admit"}
            )
        if row.get("user_id") != user or row.get("workbench_kind") != "personal_agent":
            raise WorkspaceError(
                403, {"code": "personal_agent_ownership_mismatch", "stage": "exec_admit"}
            )
        if row.get("state") != "running":
            raise WorkspaceError(
                409,
                {
                    "code": "personal_agent_not_running",
                    "state": row.get("state"),
                    "stage": "exec_admit",
                },
            )
        return row, context

    async def _probe_thin_executor(self, row: dict, *, stage: str = "exec_probe") -> dict:
        started = time.monotonic()
        last_exc: Exception | None = None
        for delay in (0.0, 0.75, 1.5):
            if delay > 0:
                await asyncio.sleep(delay)
            channel = WorkbenchChannel(row, purpose="lifecycle")
            try:
                async with asyncio.timeout(20):
                    await channel.connect()
                    return await channel.control("capabilities")
            except WorkerLost as exc:
                logger.warning(
                    "personal_agent_exec_machine_lost",
                    extra={
                        "workbench_open": {
                            "project_id": row.get("project_id"),
                            "workbench_id": row.get("id"),
                            "stage": f"{stage}_worker_lost",
                            "request_id": request_id_var.get(),
                            "elapsed_ms": int((time.monotonic() - started) * 1000),
                            "error": str(exc)[:200],
                        }
                    },
                )
                pause_lost = getattr(self.service, "_pause_lost_personal_agent", None)
                if callable(pause_lost):
                    await pause_lost(row)
                raise WorkspaceError(
                    409,
                    {
                        "code": "personal_agent_not_running",
                        "state": "stopped",
                        "stage": f"{stage}_worker_lost",
                        "retryable": True,
                    },
                ) from exc
            except (WorkerDisconnected, ConnectionError, TimeoutError, OSError) as exc:
                last_exc = exc
            finally:
                await channel.close()
        logger.warning(
            "personal_agent_exec_probe_failed",
            extra={
                "workbench_open": {
                    "project_id": row.get("project_id"),
                    "workbench_id": row.get("id"),
                    "stage": stage,
                    "request_id": request_id_var.get(),
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                    "error_type": type(last_exc).__name__ if last_exc else None,
                    "error": str(last_exc)[:300] if last_exc else None,
                }
            },
        )
        raise WorkspaceError(
            503,
            {
                "code": "personal_agent_connection_unavailable",
                "stage": stage,
                "retryable": True,
            },
        ) from last_exc

    async def issue_ticket(self, user: str, project: str) -> dict:
        row, context = await self._admitted_row(user, project)
        revision = context.get("revision") if isinstance(context, dict) else None
        activity_fn = getattr(self.service.repository, "activity", None)
        if callable(activity_fn) and revision is not None:
            await run_blocking(activity_fn, row, revision, write=False, user=user)
        cap = await self._probe_thin_executor(row, stage="exec_probe")
        if cap.get("thin_executor") != 1:
            refresher = getattr(self.service, "_maybe_refresh_personal_agent_image", None)
            if callable(refresher):
                prev_artifact = (row.get("binding") or {}).get("artifact")
                prev_image = (row.get("resource") or {}).get("image_id")
                upgraded = await refresher(user, row)
                if upgraded is not row and (
                    (upgraded.get("binding") or {}).get("artifact") != prev_artifact
                    or (upgraded.get("resource") or {}).get("image_id") != prev_image
                ):
                    row = upgraded
                    cap = await self._probe_thin_executor(row, stage="exec_upgrade_probe")
        if cap.get("thin_executor") != 1:
            raise WorkspaceError(
                503,
                {
                    "code": "personal_agent_thin_executor_unsupported",
                    "stage": "exec_capabilities",
                    "retryable": False,
                },
            )
        ticket, expires = self.tickets.issue(row, user=user)
        return {
            "ticket": ticket,
            "protocol": SUBPROTOCOL,
            "ticket_protocol_prefix": TICKET_PREFIX,
            "expires_at": expires,
        }

    async def admit(self, project: str, ticket: str) -> tuple[dict, dict]:
        claims = self.tickets.redeem(ticket, project)
        row, context = await self._admitted_row(claims["sub"], project)
        if row["id"] != claims["workbench"] or row["generation"] != claims["generation"]:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})
        return row, {**context, "user_id": claims["sub"]}

    async def bridge(self, websocket, row: dict, context: dict, *, endings=()) -> None:
        host = self.service.channel_factory(row)
        stream = None
        active_user = context.get("user_id") or row["user_id"]
        try:
            host.connection = await host.runtime.running_connection(host)
            stream = await host.runtime.open_stream(host, "agent_exec")
            await self._pump(websocket, stream, row, (*_ENDINGS, *endings), user=active_user)
        finally:
            if stream is not None:
                with suppress(Exception):
                    await stream.close()
            with suppress(Exception):
                await host.runtime.aclose()

    async def _pump(
        self, websocket, stream, row: dict, endings: tuple, *, user: str
    ) -> None:
        async def upstream():
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    return
                text = message.get("text")
                if text is None and message.get("bytes") is not None:
                    text = message["bytes"].decode("utf-8", errors="replace")
                if not text:
                    continue
                for line in text.splitlines():
                    stripped = line.strip()
                    if not stripped:
                        continue
                    encoded, err_frame = validate_upstream_frame(stripped)
                    if err_frame is not None:
                        await websocket.send_text(json.dumps(err_frame, separators=(",", ":")))
                        continue
                    await stream.write(encoded)

        async def downstream():
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            buf = ""
            while data := await stream.read(READ_LIMIT):
                buf += decoder.decode(data, final=False)
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    stripped = line.strip()
                    if stripped:
                        await websocket.send_text(stripped)
            buf += decoder.decode(b"", final=True)
            trailing = buf.strip()
            if trailing:
                await websocket.send_text(trailing)

        async def heartbeat():
            while True:
                await asyncio.sleep(HEARTBEAT_SECONDS)
                current, ctx = await self._admitted_row(user, row["project_id"])
                if current["id"] != row["id"] or current["generation"] != row["generation"]:
                    return
                revision = ctx.get("revision") if isinstance(ctx, dict) else None
                activity_fn = getattr(self.service.repository, "activity", None)
                if callable(activity_fn) and revision is not None:
                    await run_blocking(activity_fn, current, revision, write=False, user=user)

        tasks = [asyncio.create_task(job()) for job in (upstream, downstream, heartbeat)]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                error = task.exception()
                if error and not isinstance(error, endings):
                    raise error
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
