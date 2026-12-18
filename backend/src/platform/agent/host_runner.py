"""Run built-in Agent turns on a cloud computer's PuppyOne Host (step 15b).

Replaces the legacy Cloud Pi ``SubmitRun`` / ``AgentService`` path for
control-plane callers (scheduled tasks and chat apps such as Slack, Telegram,
and WeCom). Resolves the owner's cloud computer (``host_device_id``), connects
over Channel 1 SSH via :class:`~src.platform.hosts.agent_client.HostAgentClient`,
and projects Host ``DurableRun`` / ``RunEvent`` payloads into the snapshot
format expected by chat-app relays.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from src.platform.hosts.agent_client import (
    DEFAULT_HOST_POLL_INITIAL,
    DEFAULT_HOST_POLL_MAX,
    DEFAULT_HOST_WAIT_SECONDS,
    HostAgentClient,
    HostAgentError,
    HostTarget,
    resolve_host_target,
)
from src.platform.hosts.gateway import HostGateway
from src.platform.hosts.repository import HostRepository
from src.platform.hosts.ssh_authority import HostSshAuthority

logger = logging.getLogger(__name__)

BUILT_IN_PROVIDER_ID = "puppyone-agent"
# The Host's terminal ``DurableRunState``s (contract ``run_states.terminal``),
# plus older spellings a run record may still carry.
TERMINAL_RUN_STATES = frozenset(
    {"succeeded", "stopped", "failed", "conflict", "outcome_unknown", "cancelled", "interrupted"}
)
ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/gif", "image/webp"})
MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_ATTACHMENTS_PER_RUN = 4


class ImageAttachment(BaseModel):
    """Inline image attachment carried from a chat app to the cloud computer's Host."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["image"] = "image"
    name: str = Field(min_length=1, max_length=128)
    mime_type: str = Field(min_length=1, max_length=64)
    data_base64: str = Field(min_length=1)


class HostTurnRequest(BaseModel):
    """Control-plane request to execute one built-in Agent turn on a cloud computer Host."""

    model_config = ConfigDict(extra="forbid")

    project_id: str = Field(min_length=1)
    request_id: str | UUID
    prompt: str = ""
    agent_id: str | None = None
    session_id: str | None = None
    session_visibility: Literal["private", "project"] | None = None
    provider_id: str = BUILT_IN_PROVIDER_ID
    model_id: str | None = None
    effort: str | None = None
    attachments: list[ImageAttachment] = Field(default_factory=list)


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _project_tool(tool: dict[str, Any]) -> dict[str, Any]:
    projected: dict[str, Any] = {
        "call_id": str(tool.get("callId") or tool.get("call_id") or ""),
        "name": str(tool.get("name") or ""),
        "input": tool.get("input") or {},
        "state": str(tool.get("state") or "executing"),
        "output_text": str(tool.get("outputText") or tool.get("output_text") or ""),
        "is_error": bool(tool.get("isError") or tool.get("is_error") or False),
    }
    media = tool.get("media") or []
    if media:
        blocks = []
        for item in media:
            if not isinstance(item, dict):
                continue
            mime = item.get("mimeType") or item.get("mime_type") or ""
            data = item.get("dataBase64") or item.get("data_base64") or item.get("data") or ""
            if mime and data:
                blocks.append({"type": "image", "mimeType": mime, "data": data})
        if blocks:
            projected["result"] = {"content": blocks}
    return projected


def _event_belongs_to_run(event: dict[str, Any], run_id: str, session_id: str | None) -> bool:
    if (event.get("runId") or event.get("run_id") or run_id) != run_id:
        return False
    event_session = event.get("sessionId") or event.get("session_id")
    if session_id and event_session and event_session != session_id:
        return False
    kind = event.get("kind") or {}
    if kind.get("type") not in ("reset", "terminal"):
        return True
    snapshot = kind.get("run")
    if not isinstance(snapshot, dict) or snapshot.get("id") != run_id:
        return False
    return not session_id or (snapshot.get("sessionId") or snapshot.get("session_id")) == session_id


def _apply_events(run: dict[str, Any], events: list[dict[str, Any]]) -> dict[str, Any]:
    state = copy.deepcopy(run)
    tools: list[dict[str, Any]] = list(state.get("tools") or [])

    def upsert_tool(raw_tool: dict[str, Any]) -> None:
        cid = raw_tool.get("callId") or raw_tool.get("call_id")
        for idx, existing in enumerate(tools):
            if (existing.get("callId") or existing.get("call_id")) == cid:
                tools[idx] = raw_tool
                return
        tools.append(raw_tool)

    run_id = state.get("id", "")
    session_id = state.get("sessionId") or state.get("session_id")
    for event in events:
        if not _event_belongs_to_run(event, run_id, session_id):
            continue
        kind = event.get("kind") or {}
        etype = kind.get("type")
        snapshot = etype in ("reset", "terminal")
        seq = int(event["seq"]) if event.get("seq") is not None else None
        cursor = int(state.get("sequence") or 0)
        if seq is not None and (seq < cursor or (seq == cursor and not snapshot)):
            continue
        # A reset can report a failure before the Host sends the final result.
        # Only a newer terminal snapshot may correct it. Never reopen a closed run.
        if state.get("state") in TERMINAL_RUN_STATES and (
            etype != "terminal"
            or seq is None
            or seq <= cursor
            or kind["run"].get("state") not in TERMINAL_RUN_STATES
        ):
            continue
        if snapshot:
            replacement = kind["run"]
            if (replacement.get("sessionId") or replacement.get("session_id")) != session_id:
                continue
            state = copy.deepcopy(replacement)
            tools = list(state.get("tools") or [])
        elif etype == "text_delta":
            state["assistantText"] = str(state.get("assistantText") or "") + str(
                kind.get("delta") or ""
            )
            if kind.get("delta"):
                state["replyPhase"] = "streaming"
        elif etype == "questions_updated":
            state["questions"] = copy.deepcopy(kind.get("questions") or [])
        elif etype == "artifact_published":
            artifact = kind.get("artifact")
            if isinstance(artifact, dict) and artifact.get("id"):
                artifacts = state.setdefault("artifacts", [])
                for idx, existing in enumerate(artifacts):
                    if existing.get("id") == artifact["id"]:
                        artifacts[idx] = copy.deepcopy(artifact)
                        break
                else:
                    artifacts.append(copy.deepcopy(artifact))
        elif etype in ("tool_started", "tool_updated", "tool_completed"):
            if isinstance(kind.get("tool"), dict):
                upsert_tool(kind["tool"])
        elif etype == "state_changed":
            if kind.get("state"):
                state["state"] = kind["state"]
            state.pop("error_code", None)
            state.pop("errorCode", None)
            code = kind.get("error_code") or kind.get("errorCode")
            if code is not None:
                state["errorCode"] = code
            state.pop("error_message", None)
            state.pop("errorMessage", None)
            message = kind.get("error_message") or kind.get("errorMessage")
            if message:
                state["errorMessage"] = message
        if seq is not None:
            state["sequence"] = max(int(state.get("sequence") or 0), seq)
    state["tools"] = tools
    return state


def _project_web_tool(tool: dict[str, Any]) -> dict[str, Any]:
    raw_state = str(tool.get("state") or "executing")
    if raw_state not in ("waiting", "approved", "rejected", "executing", "completed"):
        raw_state = "completed" if raw_state in ("done", "succeeded", "failed", "error") else "executing"
    content: list[dict[str, Any]] = []
    output_text = str(tool.get("outputText") or tool.get("output_text") or "")
    if output_text:
        content.append({"type": "text", "text": output_text})
    for item in tool.get("media") or ():
        if not isinstance(item, dict):
            continue
        mime = item.get("mimeType") or item.get("mime_type") or ""
        data = item.get("dataBase64") or item.get("data_base64") or item.get("data") or ""
        if mime and data:
            content.append({"type": "image", "mimeType": mime, "data": data})
    is_error = bool(tool.get("isError") or tool.get("is_error") or False)
    result = {"content": content, "isError": is_error} if (content or is_error or raw_state == "completed") else None
    return {
        "call_id": str(tool.get("callId") or tool.get("call_id") or ""),
        "name": str(tool.get("name") or ""),
        "input": tool.get("input") if isinstance(tool.get("input"), dict) else {},
        "state": raw_state,
        **({"text_offset": tool["textOffset"]} if type(tool.get("textOffset")) is int and tool["textOffset"] >= 0 else {}),
        "result": result,
    }


def durable_run_to_web_run(
    run: dict[str, Any],
    *,
    project_id: str,
    owner_user_id: str,
    agent_id: str | None = None,
    events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Converts a Host Channel 1 ``DurableRun`` into the web ``AgentRun`` JSON contract."""
    merged = _apply_events(run, list(events or ()))
    created = str(merged.get("createdAt") or merged.get("created_at") or _now_iso())
    updated = str(merged.get("updatedAt") or merged.get("updated_at") or created)
    provider_id = str(merged.get("providerId") or merged.get("provider_id") or "")
    raw_state = str(merged.get("state") or "failed").replace("-", "_")
    if raw_state in ("interrupted", "cancelled", "canceled"):
        raw_state = "stopped"
    elif raw_state not in (
        "queued",
        "running",
        "waiting_approval",
        "publishing",
        "succeeded",
        "stopped",
        "failed",
        "conflict",
        "outcome_unknown",
    ):
        raw_state = "failed"
    snapshot: dict[str, Any] = {
        "text": str(merged.get("assistantText") or ""),
    }
    reasoning = merged.get("reasoningText") or merged.get("reasoning_text") or merged.get("reasoning")
    if reasoning:
        snapshot["reasoning"] = str(reasoning)
    code = merged.get("errorCode") or merged.get("error_code")
    if code:
        snapshot["code"] = str(code)
    message = merged.get("errorMessage") or merged.get("error_message")
    if isinstance(message, str) and message.strip():
        snapshot["error_message"] = message.strip()[:2000]
    phase = merged.get("replyPhase")
    if phase in ("streaming", "completed"):
        snapshot["reply_phase"] = phase
    return {
        **{key: merged[key] for key in ("questions", "artifacts") if key in merged},
        "id": str(merged.get("id") or ""),
        "project_id": project_id,
        "agent_id": agent_id or provider_id,
        "provider_id": provider_id,
        "session_id": str(merged.get("sessionId") or merged.get("session_id") or ""),
        "request_id": str(merged.get("requestId") or merged.get("request_id") or ""),
        "user_id": owner_user_id,
        "sender_name": merged.get("senderName") or merged.get("sender_name"),
        "session_visibility": "private",
        "session_owner_user_id": owner_user_id,
        "prompt": str(merged.get("prompt") or ""),
        "state": raw_state,
        "sequence": int(merged.get("sequence") or 0),
        "stop_requested": bool(merged.get("stopRequested") or merged.get("stop_requested") or False),
        "snapshot": snapshot,
        "publication": merged.get("publication"),
        "tools": [_project_web_tool(t) for t in (merged.get("tools") or ()) if isinstance(t, dict)],
        "created_at": created,
        "updated_at": updated,
    }


def session_summary_to_web_session(
    item: dict[str, Any],
    *,
    owner_user_id: str,
) -> dict[str, Any]:
    """Converts a Host Channel 1 ``SessionSummary`` into the web ``AgentSession`` contract."""
    provider_id = str(item.get("providerId") or item.get("provider_id") or "")
    now = _now_iso()
    created = str(item.get("createdAt") or item.get("created_at") or now)
    updated = str(item.get("updatedAt") or item.get("updated_at") or created)
    is_builtin = provider_id in (BUILT_IN_PROVIDER_ID, "cloud-pi", "")
    return {
        "id": str(item.get("id") or ""),
        "agent_id": provider_id,
        "provider_id": provider_id,
        "title": item.get("title"),
        "mode": "cloud_pi" if is_builtin else "byo",
        "visibility": "private",
        "owner_user_id": owner_user_id,
        "created_at": created,
        "updated_at": updated,
    }


def chat_record_session_to_web_session(
    item: dict[str, Any],
    *,
    owner_user_id: str,
) -> dict[str, Any]:
    """Converts a ``host_chat_record_sessions`` row into the web ``AgentSession`` contract."""
    base = session_summary_to_web_session(item, owner_user_id=owner_user_id)
    archived_at = item.get("archived_at")
    return {
        **base,
        "archived": bool(archived_at or item.get("archived")),
        "archived_at": archived_at,
        "last_state": item.get("last_state"),
        "last_sequence": int(item.get("last_sequence") or 0),
        "workspace_root": item.get("workspace_root"),
        "model": item.get("model"),
        "provider_session_id": item.get("provider_session_id"),
    }


def durable_run_to_snapshot(
    run: dict[str, Any],
    *,
    events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Converts a Host Channel 1 ``DurableRun`` (+ optional ``RunEvent``s) into
    the snapshot dictionary rendered by ``chat_apps.relay.render``."""
    merged = _apply_events(run, list(events or ()))
    created = str(merged.get("createdAt") or merged.get("created_at") or _now_iso())
    updated = str(merged.get("updatedAt") or merged.get("updated_at") or created)
    return {
        "id": str(merged.get("id") or ""),
        "session_id": str(merged.get("sessionId") or merged.get("session_id") or ""),
        "request_id": str(merged.get("requestId") or merged.get("request_id") or ""),
        "provider_id": merged.get("providerId")
        or merged.get("provider_id")
        or BUILT_IN_PROVIDER_ID,
        "state": str(merged.get("state") or "failed"),
        "sequence": int(merged.get("sequence") or 0),
        "stop_requested": bool(merged.get("stopRequested") or merged.get("stop_requested")),
        "prompt": str(merged.get("prompt") or ""),
        "sender_name": merged.get("senderName") or merged.get("sender_name"),
        "snapshot": {
            "text": str(merged.get("assistantText") or ""),
            "code": merged.get("errorCode") or merged.get("error_code"),
        },
        "tools": [_project_tool(t) for t in (merged.get("tools") or ()) if isinstance(t, dict)],
        "created_at": created,
        "updated_at": updated,
    }


@dataclass
class _RunBinding:
    owner: str
    target: HostTarget
    session_id: str
    project_id: str = ""
    last_seq: int = 0
    last_run: dict[str, Any] | None = None

    def to_context(self) -> dict[str, Any]:
        return {
            "device_id": str(self.target.device_id),
            "project_id": self.project_id,
            "session_id": self.session_id,
            "last_seq": self.last_seq,
        }


# Lifecycle start refusals that mean "no hours left" (rolling computer billing).
_NO_HOURS_ERRORS = frozenset({"workbench_hours_exhausted"})


def _machine_stage(machine: dict[str, Any]) -> str:
    """A new cloud computer starts first and installs its Host afterwards, in the
    background (provisioning layer ``host``); the Host then enrolls itself and the
    row gains ``host_device_id``. Until then the computer is running without a
    Host, and a turn should wait for it. A computer from before the Host has no
    such layer, and one whose layer failed will not get a Host by waiting.
    """
    if machine.get("state") != "running" or machine.get("open_requested"):
        return "machine"
    if machine.get("host_device_id"):
        return "connection"
    from src.platform.sandbox.provisioning import image_host_ready

    if image_host_ready(machine):
        return "enrollment"
    resource = machine.get("resource")
    layers = resource.get("layers") if isinstance(resource, dict) else None
    host = layers.get("host") if isinstance(layers, dict) else None
    if isinstance(host, dict) and host.get("state") != "failed":
        return "enrollment"
    return "unsupported"


async def _default_machine_resolver(owner: str, project_id: str, wake: bool) -> dict[str, Any]:
    """Look up (or wake) the owner's cloud computer for ``project_id``."""
    from src.infra.execution.runner import run_blocking
    from src.platform.access.composition import build_workbench_service

    service = build_workbench_service()
    if wake:
        row = await service.open_personal_agent(owner, project_id)
    else:
        row = await run_blocking(service.personal_agent_status, owner, project_id)
        if inspect.isawaitable(row):
            row = await row
    return row or {}


# HTTP status for each Channel 1 error code (``contracts/host-agent-session-v2.json``
# ``error_codes``); anything else, including transport failures, is 503.
_HOST_ERROR_STATUS = {
    "unauthorized": 403,
    "permission_denied": 403,
    "not_found": 404,
    "conflict": 409,
    "invalid_input": 400,
    "payload_too_large": 413,
}


def _http_error_from_host(exc: HostAgentError) -> HTTPException:
    status = _HOST_ERROR_STATUS.get(exc.code, 503)
    # The log bridge keeps only the message text, so the Host's words go in it.
    logger.warning(
        "Host Agent error %s (retryable=%s) -> HTTP %s: %s",
        exc.code,
        exc.retryable,
        status,
        exc.message[:500],
    )
    return HTTPException(status, {"code": exc.code, "message": exc.message})


# A Host that says it cannot take a turn *yet* (its Agent engine is still
# starting, e.g. a cloud computer that enrolled seconds ago) did not start a
# run, so the same request may be sent again within the turn's wait budget.
_ENGINE_NOT_READY = frozenset({"unavailable", "app_not_running"})
SUBMIT_RETRY_INITIAL = 1.0
SUBMIT_RETRY_MAX = 8.0


def _engine_not_ready(exc: HostAgentError) -> bool:
    return exc.retryable and exc.code in _ENGINE_NOT_READY


class HostAgentRunner:
    """Executes control-plane Agent turns, snapshots, and commands on cloud computer Hosts."""

    def __init__(
        self,
        *,
        machine_resolver: Callable[[str, str, bool], Any] | None = None,
        host_repository: HostRepository | None = None,
        gateway: HostGateway | None = None,
        authority: HostSshAuthority | None = None,
        host_wait_seconds: float = DEFAULT_HOST_WAIT_SECONDS,
        poll_initial: float = DEFAULT_HOST_POLL_INITIAL,
        poll_max: float = DEFAULT_HOST_POLL_MAX,
    ):
        self._machine_resolver = machine_resolver or _default_machine_resolver
        self._host_repository = host_repository
        self._gateway = gateway
        self._authority = authority
        self._host_wait_seconds = max(0.0, host_wait_seconds)
        self._poll_initial = poll_initial
        self._poll_max = poll_max
        self._runs: dict[tuple[str, str], _RunBinding] = {}

    def get_host_repository(self) -> HostRepository:
        return self._host_repository or HostRepository()

    async def resolve_host_device_readonly(self, owner: str, project_id: str) -> UUID | None:
        """Read-only lookup of the owner's cloud computer ``host_device_id`` (never wakes)."""
        machine = self._machine_resolver(owner, project_id, False)
        if inspect.isawaitable(machine):
            machine = await machine
        if not isinstance(machine, dict) or not machine:
            return None
        machine_owner = machine.get("user_id")
        if machine_owner is not None and str(machine_owner) != str(owner):
            raise HTTPException(
                403,
                {
                    "code": "host_not_owner",
                    "message": "Only the owner of this cloud computer may access its Host.",
                },
            )
        raw_device = machine.get("host_device_id")
        if not raw_device:
            return None
        try:
            return raw_device if isinstance(raw_device, UUID) else UUID(str(raw_device))
        except (ValueError, TypeError):
            return None

    async def _resolve_target(
        self,
        owner: str,
        project_id: str,
        *,
        wake: bool,
        wait_seconds: float | None = None,
    ) -> tuple[HostTarget, float]:
        budget = self._host_wait_seconds if wait_seconds is None else max(0.0, wait_seconds)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + budget
        delay = max(0.01, self._poll_initial)

        stage = "machine"
        request_open = wake
        while True:
            try:
                async with asyncio.timeout_at(deadline if budget > 0 else None):
                    # Record the intent once. Reopening on every poll can replace
                    # a failed operation before the caller sees its refusal.
                    machine = self._machine_resolver(owner, project_id, request_open)
                    request_open = False
                    if inspect.isawaitable(machine):
                        machine = await machine
            except TimeoutError as exc:
                raise HTTPException(
                    503, {"code": "cloud_computer_host_timeout", "stage": stage}
                ) from exc
            if not isinstance(machine, dict):
                raise HTTPException(409, {"code": "cloud_computer_no_host"})
            machine_owner = machine.get("user_id")
            if machine_owner is not None and str(machine_owner) != str(owner):
                raise HTTPException(
                    403,
                    {
                        "code": "host_not_owner",
                        "message": "Only the owner of this cloud computer may access its Host.",
                    },
                )
            state = str(machine.get("state") or "")
            if wake and machine.get("operation_error") in _NO_HOURS_ERRORS:
                # The start was refused because the computer's hours ran out: say
                # so now (chat apps answer "no hours left") instead of waiting out
                # the Host budget and reporting a timeout.
                raise HTTPException(
                    402,
                    {
                        "code": "runtime_credit_unavailable",
                        "message": "The cloud computer's hours have run out.",
                    },
                )
            if wake and machine.get("operation_error"):
                code = machine["operation_error"]
                status = {
                    "workbench_plan_required": 402,
                    "workbench_access_denied": 403,
                    "workbench_billing_unavailable": 503,
                    "workbench_start_timeout": 503,
                }.get(code, 409)
                raise HTTPException(status, {"code": code, "retryable": bool(machine.get("operation_retryable"))})
            stage = _machine_stage(machine)
            if stage == "connection":
                try:
                    target = resolve_host_target(
                        owner, machine["host_device_id"], repository=self._host_repository
                    )
                    return target, max(0.0, deadline - loop.time())
                except HTTPException as exc:
                    detail = exc.detail if isinstance(exc.detail, dict) else {}
                    if (
                        budget <= 0
                        or exc.status_code not in (404, 503)
                        or detail.get("code") != "device_unavailable"
                    ):
                        raise
            elif not (
                wake
                and budget > 0
                and (
                    stage == "enrollment"
                    or state in ("allocating", "resuming", "paused", "starting")
                    # The open RPC records intent before the worker takes the
                    # lease. A fresh personal computer is still retired here.
                    or (
                        state in ("retired", "pausing", "running")
                        and machine.get("open_requested") is True
                        and not machine.get("operation_error")
                    )
                )
            ):
                raise HTTPException(409, {"code": "cloud_computer_no_host", "stage": stage})
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise HTTPException(
                    503,
                    {
                        "code": "cloud_computer_host_timeout",
                        "stage": stage,
                        "message": "Cloud computer Host did not come online in time.",
                    },
                )
            await asyncio.sleep(min(delay, remaining))
            delay = min(delay * 1.5, max(delay, self._poll_max))

    async def resolve_target_status(
        self,
        owner: str,
        project_id: str,
        *,
        wake: bool = False,
        wait_seconds: float | None = None,
    ) -> tuple[HostTarget | None, str, float]:
        target, state, remaining, _ = await self.host_readiness(
            owner, project_id, wake=wake, wait_seconds=wait_seconds
        )
        return target, state, remaining

    async def host_readiness(
        self,
        owner: str,
        project_id: str,
        *,
        wake: bool = False,
        wait_seconds: float | None = None,
    ) -> tuple[HostTarget | None, str, float, str]:
        """Resolve the owner's cloud computer Host; when ``wake=False`` and the computer
        is sleeping or absent, reports the machine stage without waking it."""
        if wake:
            target, remaining = await self._resolve_target(
                owner, project_id, wake=True, wait_seconds=wait_seconds
            )
            return target, "running", remaining, "connection"
        machine = self._machine_resolver(owner, project_id, False)
        if inspect.isawaitable(machine):
            machine = await machine
        if not isinstance(machine, dict) or not machine:
            return None, "absent", 0.0, "machine"
        machine_owner = machine.get("user_id")
        if machine_owner is not None and str(machine_owner) != str(owner):
            raise HTTPException(
                403,
                {
                    "code": "host_not_owner",
                    "message": "Only the owner of this cloud computer may access its Host.",
                },
            )
        state = str(machine.get("state") or "paused")
        raw_device = machine.get("host_device_id")
        stage = _machine_stage(machine)
        if stage == "unsupported":
            raise HTTPException(409, {"code": "cloud_computer_no_host", "stage": stage})
        if stage != "connection":
            return None, state, 0.0, stage
        try:
            target = resolve_host_target(owner, raw_device, repository=self._host_repository)
            return target, state, 0.0, stage
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            if exc.status_code in (404, 503) and detail.get("code") == "device_unavailable":
                return None, state, 0.0, stage
            raise

    def _connect(self, target: HostTarget, *, wait_seconds: float = 0.0):
        return HostAgentClient.connect(
            target,
            gateway=self._gateway,
            authority=self._authority,
            wait_seconds=wait_seconds,
            poll_initial=self._poll_initial,
            poll_max=self._poll_max,
        )

    async def submit_to_host(
        self, target: HostTarget, remaining: float, *, request_id: str, **turn: Any
    ) -> dict[str, Any]:
        """One admission policy for web, scheduled tasks and chat apps.

        Retry only a pre-admission refusal. After a lost acknowledgement the
        only safe automatic operation is a receipt lookup on a fresh channel.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + remaining
        delay = SUBMIT_RETRY_INITIAL
        while True:
            sent = False
            try:
                async with asyncio.timeout_at(deadline):
                    async with self._connect(
                        target, wait_seconds=max(0.0, deadline - loop.time())
                    ) as client:
                        sent = True
                        return await client.submit(request_id=request_id, **turn)
            except TimeoutError as exc:
                if sent:
                    raise HTTPException(
                        503,
                        {
                            "code": "outcome_unknown",
                            "stage": "receipt",
                            "request_id": request_id,
                        },
                    ) from exc
                raise HTTPException(
                    503, {"code": "cloud_computer_host_timeout", "stage": "connection"}
                ) from exc
            except HostAgentError as exc:
                if sent and exc.code in {"Timeout", "Disconnected", "ProtocolError"}:
                    if loop.time() < deadline:
                        try:
                            async with asyncio.timeout(deadline - loop.time()):
                                async with self._connect(target, wait_seconds=0) as fresh:
                                    receipt = await fresh.receipt(request_id)
                                    if (
                                        isinstance(receipt, dict)
                                        and receipt.get("id")
                                        and (
                                            receipt.get("requestId")
                                            or receipt.get("request_id")
                                            or request_id
                                        )
                                        == request_id
                                    ):
                                        return receipt
                        except (HostAgentError, HTTPException, TimeoutError, OSError):
                            pass
                    raise HTTPException(
                        503,
                        {"code": "outcome_unknown", "stage": "receipt", "request_id": request_id},
                    ) from exc
                if not sent or not _engine_not_ready(exc) or deadline - loop.time() <= delay:
                    error = _http_error_from_host(exc)
                    error.detail["stage"] = "engine" if sent else "connection"
                    raise error from exc
                logger.info("Host Agent engine not ready (%s), retrying in %ss", exc.code, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, SUBMIT_RETRY_MAX)

    async def submit_async(
        self,
        owner: str,
        request: HostTurnRequest,
        *,
        interactive: bool = True,
    ) -> dict[str, Any]:
        # Step 17b: both interactive (Slack/web) and scheduled tasks wake sleeping
        # cloud computers and wait up to ``host_wait_seconds`` for the Host to connect.
        target, remaining = await self._resolve_target(owner, request.project_id, wake=True)
        attachments = [
            {
                "kind": att.kind,
                "name": att.name,
                "mimeType": att.mime_type,
                "dataBase64": att.data_base64,
            }
            for att in (request.attachments or ())
        ]
        run = await self.submit_to_host(
            target,
            remaining,
            request_id=str(request.request_id),
            prompt=request.prompt,
            session_id=request.session_id,
            provider_id=request.provider_id or BUILT_IN_PROVIDER_ID,
            model_id=request.model_id,
            effort=request.effort,
            attachments=attachments,
        )
        snap = durable_run_to_snapshot(run)
        binding = _RunBinding(
            owner=owner,
            target=target,
            session_id=snap["session_id"],
            project_id=request.project_id,
            last_seq=snap["sequence"],
            last_run=run,
        )
        if snap["state"] in TERMINAL_RUN_STATES:
            self._runs.pop((owner, snap["id"]), None)
            snap["host_run"] = None
        else:
            self._runs[(owner, snap["id"])] = binding
            snap["host_run"] = binding.to_context()
        return snap

    async def _restore_binding(
        self, owner: str, run_id: str, context: dict[str, Any] | None
    ) -> _RunBinding | None:
        binding = self._runs.get((owner, str(run_id)))
        if binding is not None:
            return binding
        if not isinstance(context, dict):
            return None
        project_id = str(context.get("project_id") or "")
        device_id = context.get("device_id")
        session_id = str(context.get("session_id") or "")
        last_seq = int(context.get("last_seq") or 0)
        target: HostTarget | None = None
        if device_id:
            try:
                target = resolve_host_target(
                    owner, str(device_id), repository=self._host_repository
                )
            except HTTPException:
                if not project_id:
                    raise
        if target is None:
            if not project_id:
                return None
            target, _remaining = await self._resolve_target(owner, project_id, wake=True)
        binding = _RunBinding(
            owner=owner,
            target=target,
            session_id=session_id,
            project_id=project_id,
            last_seq=last_seq,
            last_run=None,
        )
        self._runs[(owner, str(run_id))] = binding
        return binding

    async def snapshot_async(
        self,
        owner: str,
        run_id: str,
        *,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        binding = await self._restore_binding(owner, run_id, context)
        if binding is None:
            raise HTTPException(404, {"code": "host_run_not_found"})
        try:
            async with self._connect(binding.target) as client:
                runs = await client.get_runs(binding.session_id) if binding.session_id else []
                match = next((r for r in runs if str(r.get("id")) == str(run_id)), None)
                events = await client.poll_events(str(run_id), after_seq=binding.last_seq)
        except HostAgentError as exc:
            raise _http_error_from_host(exc) from exc

        base = match if match is not None else binding.last_run
        if base is None:
            raise HTTPException(404, {"code": "host_run_not_found"})
        merged = _apply_events(base, events)
        binding.last_run = merged
        binding.last_seq = max(binding.last_seq, int(merged.get("sequence") or 0))
        snap = durable_run_to_snapshot(merged)
        if snap["state"] in TERMINAL_RUN_STATES:
            self._runs.pop((owner, str(run_id)), None)
            snap["host_run"] = None
        else:
            snap["host_run"] = binding.to_context()
        return snap

    async def command_async(
        self,
        owner: str,
        run_id: str,
        command: str,
        *,
        context: dict[str, Any] | None = None,
        **values: Any,
    ) -> dict[str, Any]:
        binding = await self._restore_binding(owner, run_id, context)
        if binding is None:
            raise HTTPException(404, {"code": "host_run_not_found"})
        try:
            async with self._connect(binding.target) as client:
                if command == "stop":
                    run = await client.stop(str(run_id))
                elif command == "approve":
                    run = await client.resolve_approval(
                        str(run_id),
                        str(values["call"]),
                        str(values["decision"]),
                        allow=bool(values["allow"]),
                    )
                else:
                    raise HTTPException(400, {"code": "unsupported_host_command"})
        except HostAgentError as exc:
            raise _http_error_from_host(exc) from exc

        binding.last_run = run
        binding.last_seq = max(binding.last_seq, int(run.get("sequence") or 0))
        snap = durable_run_to_snapshot(run)
        if snap["state"] in TERMINAL_RUN_STATES:
            self._runs.pop((owner, str(run_id)), None)
            snap["host_run"] = None
        else:
            snap["host_run"] = binding.to_context()
        return snap

_runner: HostAgentRunner | None = None


def get_host_agent_runner() -> HostAgentRunner:
    global _runner
    if _runner is None:
        _runner = HostAgentRunner()
    return _runner
