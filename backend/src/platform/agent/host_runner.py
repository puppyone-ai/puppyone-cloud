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
TERMINAL_RUN_STATES = frozenset({"succeeded", "failed", "stopped", "cancelled", "interrupted"})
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

    for event in events:
        kind = event.get("kind") or {}
        etype = kind.get("type")
        if etype in ("reset", "terminal") and isinstance(kind.get("run"), dict):
            state = copy.deepcopy(kind["run"])
            tools = list(state.get("tools") or [])
        elif etype == "text_delta":
            state["assistantText"] = str(state.get("assistantText") or "") + str(
                kind.get("delta") or ""
            )
        elif etype in ("tool_started", "tool_updated", "tool_completed"):
            if isinstance(kind.get("tool"), dict):
                upsert_tool(kind["tool"])
        elif etype == "state_changed":
            if kind.get("state"):
                state["state"] = kind["state"]
            if "error_code" in kind and kind["error_code"] is not None:
                state["errorCode"] = kind["error_code"]
            elif "errorCode" in kind and kind["errorCode"] is not None:
                state["errorCode"] = kind["errorCode"]
        if event.get("seq") is not None:
            state["sequence"] = max(int(state.get("sequence") or 0), int(event["seq"]))
    state["tools"] = tools
    return state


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
        "provider_id": merged.get("providerId") or merged.get("provider_id") or BUILT_IN_PROVIDER_ID,
        "state": str(merged.get("state") or "failed"),
        "sequence": int(merged.get("sequence") or 0),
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


async def _default_machine_resolver(owner: str, project_id: str, wake: bool) -> dict[str, Any]:
    """Look up (or wake) the owner's cloud computer for ``project_id``."""
    from src.platform.access.composition import build_workbench_service

    service = build_workbench_service()
    if wake:
        row = await service.open_personal_agent(owner, project_id)
    else:
        row = await service.personal_agent_status(owner, project_id)
        if row is None or row.get("state") != "running" or not row.get("host_device_id"):
            row = await service.open_personal_agent(owner, project_id)
    return row or {}


def _http_error_from_host(exc: HostAgentError) -> HTTPException:
    if exc.code in ("Unauthorized", "PermissionDenied"):
        return HTTPException(403, {"code": exc.code, "message": exc.message})
    if exc.code in ("NotFound",):
        return HTTPException(404, {"code": exc.code, "message": exc.message})
    if exc.code in ("Conflict", "AlreadyResolved"):
        return HTTPException(409, {"code": exc.code, "message": exc.message})
    if exc.code in ("InvalidInput",):
        return HTTPException(400, {"code": exc.code, "message": exc.message})
    return HTTPException(503, {"code": exc.code, "message": exc.message})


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

        while True:
            machine = self._machine_resolver(owner, project_id, wake)
            if inspect.isawaitable(machine):
                machine = await machine
            if not isinstance(machine, dict):
                raise HTTPException(409, {"code": "cloud_computer_no_host"})
            state = str(machine.get("state") or "")
            raw_device = machine.get("host_device_id")
            if raw_device:
                try:
                    target = resolve_host_target(
                        owner, raw_device, repository=self._host_repository
                    )
                    remaining = max(0.0, deadline - loop.time())
                    return target, remaining
                except HTTPException as exc:
                    detail = exc.detail if isinstance(exc.detail, dict) else {}
                    if (
                        budget > 0
                        and exc.status_code in (404, 503)
                        and detail.get("code") == "device_unavailable"
                    ):
                        remaining = deadline - loop.time()
                        if remaining <= 0:
                            raise HTTPException(
                                503,
                                {
                                    "code": "cloud_computer_host_timeout",
                                    "message": "Cloud computer Host did not come online in time.",
                                },
                            ) from exc
                        await asyncio.sleep(min(delay, remaining))
                        delay = min(delay * 1.5, max(delay, self._poll_max))
                        continue
                    raise
            # A waking/allocating cloud computer may still be enrolling its Host; wait within budget.
            if wake and budget > 0 and state in ("allocating", "resuming", "paused", "starting"):
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise HTTPException(
                        503,
                        {
                            "code": "cloud_computer_host_timeout",
                            "message": "Cloud computer Host did not come online in time.",
                        },
                    )
                await asyncio.sleep(min(delay, remaining))
                delay = min(delay * 1.5, max(delay, self._poll_max))
                continue
            # Decision A: legacy cloud computers without a Host are not upgraded in place.
            raise HTTPException(409, {"code": "cloud_computer_no_host"})

    def _connect(self, target: HostTarget, *, wait_seconds: float = 0.0):
        return HostAgentClient.connect(
            target,
            gateway=self._gateway,
            authority=self._authority,
            wait_seconds=wait_seconds,
            poll_initial=self._poll_initial,
            poll_max=self._poll_max,
        )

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
        try:
            async with self._connect(target, wait_seconds=remaining) as client:
                run = await client.submit(
                    request_id=str(request.request_id),
                    prompt=request.prompt,
                    session_id=request.session_id,
                    provider_id=request.provider_id or BUILT_IN_PROVIDER_ID,
                    model_id=request.model_id,
                    effort=request.effort,
                    attachments=attachments,
                )
        except HostAgentError as exc:
            raise _http_error_from_host(exc) from exc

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
