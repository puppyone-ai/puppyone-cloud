"""Owner-only, read-only access to a cloud computer's persisted chat records (step 17g).

A cloud computer's PuppyOne Host writes sessions and append-only events into
``host_chat_record_sessions`` / ``host_chat_record_events`` via the device-signed
``/chat-records/*`` routes (ADR-026). This module exposes strictly read-only
helpers so the device's authenticated human owner (mobile, desktop, or web) can
list sessions and read incremental events without waking a sleeping cloud computer.

Writes stay exclusively on the device-signed ``chat_records`` routes.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException

from .repository import HostRepository


def _refusal(exc: Exception) -> HTTPException:
    code = getattr(exc, "code", "")
    if code == "42501":
        return HTTPException(403, {"code": "host_access_denied"})
    if code == "22023":
        return HTTPException(400, {"code": "invalid_chat_history_request"})
    return HTTPException(503, {"code": "chat_history_unavailable"})


def verify_active_owned_device(
    repository: HostRepository,
    owner: str,
    device_id: UUID | str,
) -> None:
    """Explicitly confirm ``device_id`` exists, belongs to ``owner``, and is active.

    Both ``host_device_key`` and the ``host_chat_record_*`` SQL procedures check
    ``host_devices(id = p_device AND owner_user_id = p_owner AND state = 'active')``
    and fail closed with SQLSTATE ``42501`` when the caller is not the owner or
    the device is missing/revoked.
    """
    try:
        record = repository.command(
            "host_device_key",
            p_owner=str(owner),
            p_device=str(device_id),
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _refusal(exc) from exc
    if not isinstance(record, dict) or not record.get("public_key"):
        raise HTTPException(403, {"code": "host_access_denied"})


def list_owner_chat_sessions(
    repository: HostRepository,
    owner: str,
    device_id: UUID | str,
    *,
    workspace_root: str | None = None,
    provider_id: str | None = None,
    include_archived: bool = False,
    limit: int | None = None,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """List non-deleted chat record sessions for an active device owned by ``owner``."""
    if (limit is not None and limit < 0) or offset < 0:
        raise HTTPException(
            400,
            {"code": "invalid_pagination", "message": "limit and offset must not be negative"},
        )
    verify_active_owned_device(repository, owner, device_id)
    try:
        rows = repository.command(
            "host_chat_record_sessions_list",
            p_owner=str(owner),
            p_device=str(device_id),
            p_workspace_root=workspace_root,
            p_provider_id=provider_id,
            p_include_archived=include_archived,
            p_include_deleted=False,
            p_limit=limit,
            p_offset=offset,
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _refusal(exc) from exc
    return list(rows or [])


def get_owner_chat_session_events(
    repository: HostRepository,
    owner: str,
    device_id: UUID | str,
    session_id: str,
    *,
    after: int = 0,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Read one session and its ordered events with ``sequence > after``."""
    if after < 0:
        raise HTTPException(
            400,
            {"code": "invalid_cursor", "message": "after must not be negative"},
        )
    verify_active_owned_device(repository, owner, device_id)
    try:
        payload = repository.command(
            "host_chat_record_session_get",
            p_owner=str(owner),
            p_device=str(device_id),
            p_session_id=session_id,
            p_workspace_root=workspace_root,
            p_with_events=True,
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _refusal(exc) from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("session"), dict):
        raise HTTPException(404, {"code": "chat_session_not_found"})

    session = dict(payload["session"])
    raw_events = [
        dict(event)
        for event in (payload.get("events") or ())
        if isinstance(event, dict)
    ]
    raw_events.sort(key=lambda item: int(item.get("sequence") or 0))
    session_last = int(session.get("last_sequence") or 0)
    max_event_seq = max((int(item.get("sequence") or 0) for item in raw_events), default=0)
    last_sequence = max(session_last, max_event_seq)
    filtered = [item for item in raw_events if int(item.get("sequence") or 0) > after]
    return {
        "session": session,
        "events": filtered,
        "last_sequence": last_sequence,
    }
