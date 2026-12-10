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
    last_seq: int = 0
    last_run: dict[str, Any] | None = None


def _default_machine_resolver(owner: str, project_id: str, wake: bool) -> dict[str, Any]:
    """Look up (or wake) the owner's cloud computer for ``project_id``."""
    from src.platform.access.composition import build_workbench_service

    service = build_workbench_service()

    async def _fetch():
        if wake:
            row = await service.open_personal_agent(owner, project_id)
        else:
            row = await service.personal_agent_status(owner, project_id)
            if row is None or not row.get("host_device_id"):
                row = await service.open_personal_agent(owner, project_id)
        return row or {}

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_fetch())
    return _fetch()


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
    ):
        self._machine_resolver = machine_resolver or _default_machine_resolver
        self._host_repository = host_repository
        self._gateway = gateway
        self._authority = authority
        self._runs: dict[tuple[str, str], _RunBinding] = {}

    async def _resolve_target(self, owner: str, project_id: str, *, wake: bool) -> HostTarget:
        machine = self._machine_resolver(owner, project_id, wake)
        if inspect.isawaitable(machine):
            machine = await machine
        if not isinstance(machine, dict):
            raise HTTPException(409, {"code": "cloud_computer_no_host"})
        raw_device = machine.get("host_device_id")
        if not raw_device:
            # Decision A: legacy cloud computers without a Host are not upgraded in place.
            raise HTTPException(409, {"code": "cloud_computer_no_host"})
        return resolve_host_target(owner, raw_device, repository=self._host_repository)

    def _connect(self, target: HostTarget):
        return HostAgentClient.connect(
            target,
            gateway=self._gateway,
            authority=self._authority,
        )

    async def submit_async(
        self,
        owner: str,
        request: HostTurnRequest,
        *,
        interactive: bool = True,
    ) -> dict[str, Any]:
        target = await self._resolve_target(owner, request.project_id, wake=interactive)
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
            async with self._connect(target) as client:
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
        self._runs[(owner, snap["id"])] = _RunBinding(
            owner=owner,
            target=target,
            session_id=snap["session_id"],
            last_seq=snap["sequence"],
            last_run=run,
        )
        return snap

    async def snapshot_async(self, owner: str, run_id: str) -> dict[str, Any]:
        binding = self._runs.get((owner, str(run_id)))
        if binding is None:
            raise HTTPException(404, {"code": "host_run_not_found"})
        try:
            async with self._connect(binding.target) as client:
                runs = await client.get_runs(binding.session_id)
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
        return durable_run_to_snapshot(merged)

    async def command_async(
        self,
        owner: str,
        run_id: str,
        command: str,
        **values: Any,
    ) -> dict[str, Any]:
        binding = self._runs.get((owner, str(run_id)))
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
        return durable_run_to_snapshot(run)

    # Synchronous wrappers for thread-pool callers (APScheduler, sync services).
    def submit(
        self,
        owner: str,
        request: HostTurnRequest,
        *,
        interactive: bool = True,
    ) -> dict[str, Any]:
        return asyncio.run(self.submit_async(owner, request, interactive=interactive))

    def snapshot(self, owner: str, run_id: str) -> dict[str, Any]:
        return asyncio.run(self.snapshot_async(owner, run_id))

    def command(self, owner: str, run_id: str, command: str, **values: Any) -> dict[str, Any]:
        return asyncio.run(self.command_async(owner, run_id, command, **values))


_runner: HostAgentRunner | None = None


def get_host_agent_runner() -> HostAgentRunner:
    global _runner
    if _runner is None:
        _runner = HostAgentRunner()
    return _runner
