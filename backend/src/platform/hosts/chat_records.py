"""A cloud computer's chat records, kept by the Cloud for its headless Host.

ADR-026: the record lives where the Agent runs. A user's own computer keeps its
records in its ``chats.sqlite``; a cloud computer's Host keeps them here, under
its own device, so they outlive the machine and its owner can read them. No
person is signed in on a cloud computer: every request is signed by the
device key over the method, the path with its query and the body's SHA-256
(scope ``chat-records``), and names its account in ``X-PuppyOne-Device-Owner``,
which the signature covers.

The contract is the desktop client's (``RemoteChatRecords`` in puppyone
``core/agent/src/agent/storage/remote_chat_records.rs``); 404 means "no such
session", 409 a conflicting or non-contiguous event.
"""

import hashlib
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from src.infra.execution.runner import run_blocking

from .connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    HostConnectionAuth,
)
from .repository import HostRepository

RECORDS_SCOPE = "chat-records"
OWNER_HEADER = "X-PuppyOne-Device-Owner"
# A batch of events in one request; the desktop flushes far fewer.
MAX_EVENTS_PER_APPEND = 1000

router = APIRouter(prefix="/devices/{device_id}/chat-records", tags=["hosts"])


def records_target(method: str, path: str, body: bytes) -> str:
    """What a records request's signature covers (the desktop's ``records_target``)."""
    return f"{method} {path} sha256:{hashlib.sha256(body).hexdigest()}"


def _signed_path(request: Request) -> str:
    """The path exactly as the client sent it (percent-encoded), with its query."""
    raw = request.scope.get("raw_path")
    path = raw.decode("latin-1").split("?", 1)[0] if raw else request.url.path
    query = request.scope.get("query_string", b"").decode("latin-1")
    return f"{path}?{query}" if query else path


class Records:
    """The records commands for one verified device."""

    def __init__(self, repository: HostRepository, owner: str, device: UUID):
        self.repository, self.owner, self.device = repository, owner, str(device)

    def command(self, name: str, **params):
        return self.repository.command(name, p_owner=self.owner, p_device=self.device, **params)


def get_repository() -> HostRepository:
    return HostRepository()


def get_records_auth(repository: HostRepository = Depends(get_repository)) -> HostConnectionAuth:
    return HostConnectionAuth(repository)


async def device_records(
    device_id: UUID,
    request: Request,
    repository: HostRepository = Depends(get_repository),
    connection: HostConnectionAuth = Depends(get_records_auth),
) -> Records:
    """Only the device named in the path, proving itself with its own key."""
    owner_header = request.headers.get(OWNER_HEADER)
    if not owner_header:
        raise HTTPException(401, {"code": "device_proof_required"})
    try:
        owner = str(UUID(owner_header.strip()))
    except ValueError as exc:
        raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
    body = await request.body()
    await run_blocking(
        connection.verify_caller,
        owner,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope=RECORDS_SCOPE,
        target=records_target(request.method, _signed_path(request), body),
        expected_device=device_id,
    )
    return Records(repository, owner, device_id)


class ChatRecordSession(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=200)
    workspace_root: str = Field(max_length=4096)
    provider_id: str = Field(min_length=1, max_length=120)
    provider_session_id: str | None = Field(default=None, max_length=512)
    title: str = Field(max_length=1000)
    title_source: str = Field(max_length=64)
    model: str | None = Field(default=None, max_length=200)
    selection: dict[str, Any] = Field(default_factory=dict)
    sandboxed: bool = False
    source_scope_id: str | None = Field(default=None, max_length=200)
    last_state: str = Field(max_length=64)
    last_sequence: int = Field(default=0, ge=0)
    created_at: str = Field(max_length=64)
    updated_at: str = Field(max_length=64)
    archived_at: str | None = Field(default=None, max_length=64)
    deleted_at: str | None = Field(default=None, max_length=64)


class ChatRecordPatch(BaseModel):
    """An absent key leaves its column alone; null clears it."""
    model_config = ConfigDict(extra="forbid")
    provider_session_id: str | None = Field(default=None, max_length=512)
    title: str | None = Field(default=None, max_length=1000)
    title_source: str | None = Field(default=None, max_length=64)
    model: str | None = Field(default=None, max_length=200)
    selection: dict[str, Any] | None = None
    sandboxed: bool | None = None
    source_scope_id: str | None = Field(default=None, max_length=200)
    last_state: str | None = Field(default=None, max_length=64)
    updated_at: str | None = Field(default=None, max_length=64)
    archived_at: str | None = Field(default=None, max_length=64)
    deleted_at: str | None = Field(default=None, max_length=64)


class ChatRecordEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = 1
    kind: str = Field(min_length=1, max_length=200)
    turn_id: str | None = Field(default=None, max_length=200)
    item_id: str | None = Field(default=None, max_length=200)
    emitted_at: str = Field(max_length=64)
    envelope: Any = None


class ChatRecordAppend(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start_sequence: int
    events: list[ChatRecordEvent] = Field(default_factory=list, max_length=MAX_EVENTS_PER_APPEND)
    session_patch: ChatRecordPatch | None = None


class ChatRecordArchive(BaseModel):
    model_config = ConfigDict(extra="forbid")
    archived_at: str = Field(min_length=1, max_length=64)


class ChatRecordDelete(BaseModel):
    model_config = ConfigDict(extra="forbid")
    deleted_at: str = Field(min_length=1, max_length=64)


def _refusal(exc: Exception) -> HTTPException:
    code = getattr(exc, "code", "")
    if code == "PT409":
        return HTTPException(409, getattr(exc, "message", None) or "Conflicting chat record")
    if code == "22023":
        return HTTPException(400, "Invalid chat record")
    if code == "42501":
        return HTTPException(403, {"code": "device_revoked"})
    return HTTPException(503, {"code": "records_unavailable"})


async def _run(command, name: str, **params):
    try:
        return await run_blocking(command, name, **params)
    except HTTPException:
        raise
    except Exception as exc:
        raise _refusal(exc) from exc


def _found(value):
    if value is None:
        raise HTTPException(404, "Unknown chat session")
    return value


@router.put("/sessions/{session_id}")
async def put_session(session_id: str, body: ChatRecordSession, records: Records = Depends(device_records)):
    if body.id != session_id:
        raise HTTPException(400, "The session's id differs from its path")
    return await _run(records.command, "host_chat_record_session_put", p_session=body.model_dump())


@router.patch("/sessions/{session_id}")
async def patch_session(session_id: str, body: ChatRecordPatch, records: Records = Depends(device_records)):
    return _found(await _run(records.command, "host_chat_record_session_patch", p_session_id=session_id,
                             p_patch=body.model_dump(exclude_unset=True)))


@router.post("/sessions/{session_id}/events")
async def append_events(session_id: str, body: ChatRecordAppend, records: Records = Depends(device_records)):
    if body.start_sequence < 1:
        raise HTTPException(400, f"Event sequence must start at 1 or higher, got {body.start_sequence}.")
    patch = body.session_patch.model_dump(exclude_unset=True) if body.session_patch else None
    return _found(await _run(records.command, "host_chat_record_events_append", p_session_id=session_id,
                             p_start=body.start_sequence,
                             p_events=[event.model_dump() for event in body.events], p_patch=patch))


@router.get("/sessions/{session_id}")
async def get_session(session_id: str, workspace_root: str | None = None,
                      records: Records = Depends(device_records)):
    return _found(await _run(records.command, "host_chat_record_session_get", p_session_id=session_id,
                             p_workspace_root=workspace_root, p_with_events=False))


@router.get("/sessions/{session_id}/events")
async def load_session(session_id: str, workspace_root: str | None = None,
                       records: Records = Depends(device_records)):
    return _found(await _run(records.command, "host_chat_record_session_get", p_session_id=session_id,
                             p_workspace_root=workspace_root, p_with_events=True))


@router.get("/sessions")
async def list_sessions(workspace_root: str | None = None, provider_id: str | None = None,
                        include_archived: bool = False, include_deleted: bool = False,
                        limit: int | None = None, offset: int = 0,
                        records: Records = Depends(device_records)):
    if (limit is not None and limit < 0) or offset < 0:
        raise HTTPException(400, "limit and offset are not negative")
    sessions = await _run(records.command, "host_chat_record_sessions_list", p_workspace_root=workspace_root,
                          p_provider_id=provider_id, p_include_archived=include_archived,
                          p_include_deleted=include_deleted, p_limit=limit, p_offset=offset)
    return {"sessions": sessions or []}


@router.get("/provider-sessions/{provider_id}/{provider_session_id}")
async def find_provider_session(provider_id: str, provider_session_id: str,
                                records: Records = Depends(device_records)):
    return _found(await _run(records.command, "host_chat_record_provider_session", p_provider_id=provider_id,
                             p_provider_session_id=provider_session_id))


@router.post("/sessions/{session_id}/archive")
async def archive_session(session_id: str, body: ChatRecordArchive, records: Records = Depends(device_records)):
    if not await _run(records.command, "host_chat_record_session_mark", p_session_id=session_id,
                      p_column="archived_at", p_at=body.archived_at):
        raise HTTPException(404, "Unknown chat session")
    return {}


@router.post("/sessions/{session_id}/delete")
async def delete_session(session_id: str, body: ChatRecordDelete, records: Records = Depends(device_records)):
    if not await _run(records.command, "host_chat_record_session_mark", p_session_id=session_id,
                      p_column="deleted_at", p_at=body.deleted_at):
        raise HTTPException(404, "Unknown chat session")
    return {}


@router.delete("/sessions/{session_id}", status_code=204)
async def purge_session(session_id: str, records: Records = Depends(device_records)):
    await _run(records.command, "host_chat_record_session_purge", p_session_id=session_id)
    return Response(status_code=204)
