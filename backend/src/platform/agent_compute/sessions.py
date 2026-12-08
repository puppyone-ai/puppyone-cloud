"""Cloud-synced control-plane store for Personal BYO Agent conversations.

Each record belongs strictly to `(project_id, user_id, session_id)`:
- Private to `user_id` even on shared Team Cloud Machines (never leaked to
  teammates, matching Personal Agent VM ownership isolation).
- Extensible (`cli` accepts any lowercase provider slug, `provider_sessions`
  maps CLI id -> native thread id, `metadata` holds forward-compatible keys).
- Soft-delete tombstones (`deleted_at`) prevent a deleted conversation from
  being resurrected by another device's stale local cache.
- Monotonic `updated_at_ms` / `next_seq` guard prevents a stale device write
  from overwriting a newer turn synced from another computer.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

TABLE = "personal_agent_sessions"
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._:-]{0,63}$")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_MAX_RUNS_PER_SESSION = 500


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_ms() -> int:
    return int(datetime.now(timezone.utc).timestamp() * 1000)


class PersonalAgentSessionUpsert(BaseModel):
    """Idempotent upsert payload matching desktop `ByoSessionRecord`."""

    model_config = ConfigDict(extra="allow")

    version: int = Field(default=1, ge=1, le=100)
    cli: str = Field(min_length=1, max_length=64)
    runtime_id: str = Field(default="", max_length=128)
    title: str = Field(default="", max_length=300)
    model: str | None = Field(default=None, max_length=200)
    reasoning_effort: str | None = Field(default=None, max_length=64)
    created_at: str | None = Field(default=None, max_length=64)
    updated_at: str | None = Field(default=None, max_length=64)
    updated_at_ms: int = Field(default=0, ge=0)
    next_seq: int = Field(default=1, ge=1)
    provider_sessions: dict[str, str] = Field(default_factory=dict)
    runs: list[dict[str, Any]] = Field(default_factory=list, max_length=_MAX_RUNS_PER_SESSION)
    terminal_state: str | None = Field(default=None, max_length=64)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("cli")
    @classmethod
    def validate_cli(cls, value: str) -> str:
        normalized = value.strip().lower()
        if not _SLUG_RE.fullmatch(normalized):
            raise ValueError("cli must be a lowercase provider slug")
        return normalized


def validate_session_id(session_id: str) -> str:
    cleaned = session_id.strip()
    if not _SESSION_ID_RE.fullmatch(cleaned):
        raise HTTPException(422, "Invalid personal agent session_id")
    return cleaned


def _derived_terminal_state(runs: list[dict[str, Any]], explicit: str | None) -> str | None:
    if explicit and explicit.strip():
        return explicit.strip()
    if not runs:
        return None
    last = runs[-1]
    if not isinstance(last, dict):
        return None
    state = str(last.get("state") or "").strip().lower()
    if state in {"succeeded", "completed"}:
        return "completed"
    if state == "failed":
        return "failed"
    if state in {"stopped", "cancelled"}:
        return "stopped"
    return state or None


def _row_to_summary(row: dict[str, Any]) -> dict[str, Any]:
    cli = str(row.get("cli") or "")
    provider_sessions = row.get("provider_sessions")
    provider_session_id = None
    if isinstance(provider_sessions, dict) and cli:
        raw = provider_sessions.get(cli)
        if isinstance(raw, str) and raw.strip():
            provider_session_id = raw.strip()
    return {
        "session_id": str(row["session_id"]),
        "project_id": str(row["project_id"]),
        "cli": cli,
        "runtime_id": str(row.get("runtime_id") or ""),
        "title": str(row.get("title") or ""),
        "created_at": str(row.get("created_at") or ""),
        "updated_at": str(row.get("updated_at") or ""),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
        "provider_session_id": provider_session_id,
        "terminal_state": row.get("terminal_state"),
    }


def _row_to_record(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "version": int(row.get("schema_version") or 1),
        "session_id": str(row["session_id"]),
        "project_id": str(row["project_id"]),
        "cli": str(row.get("cli") or ""),
        "runtime_id": str(row.get("runtime_id") or ""),
        "model": row.get("model"),
        "reasoning_effort": row.get("reasoning_effort"),
        "title": str(row.get("title") or ""),
        "created_at": str(row.get("created_at") or ""),
        "updated_at": str(row.get("updated_at") or ""),
        "updated_at_ms": int(row.get("updated_at_ms") or 0),
        "next_seq": int(row.get("next_seq") or 1),
        "provider_sessions": row.get("provider_sessions") or {},
        "runs": row.get("runs") or [],
        "metadata": row.get("metadata") or {},
    }


class PersonalAgentSessionStore:
    """Supabase persistence adapter for `public.personal_agent_sessions`."""

    def __init__(self, client=None):
        if client is None:
            from src.infra.supabase.dependencies import get_supabase_client

            client = get_supabase_client()
        self._client = client

    def list_sessions(
        self, *, user_id: str, project_id: str, limit: int = 200
    ) -> dict[str, Any]:
        capped = max(1, min(int(limit), 200))
        active_rows = (
            self._client.table(TABLE)
            .select(
                "session_id,project_id,cli,runtime_id,title,created_at,updated_at,"
                "updated_at_ms,provider_sessions,terminal_state"
            )
            .eq("project_id", project_id)
            .eq("user_id", user_id)
            .is_("deleted_at", "null")
            .order("updated_at_ms", desc=True)
            .limit(capped)
            .execute()
            .data
            or []
        )
        deleted_rows = (
            self._client.table(TABLE)
            .select("session_id")
            .eq("project_id", project_id)
            .eq("user_id", user_id)
            .not_.is_("deleted_at", "null")
            .order("deleted_at", desc=True)
            .limit(capped)
            .execute()
            .data
            or []
        )
        return {
            "sessions": [_row_to_summary(row) for row in active_rows],
            "deleted_session_ids": [str(row["session_id"]) for row in deleted_rows],
        }

    def get_session(
        self, *, user_id: str, project_id: str, session_id: str
    ) -> dict[str, Any] | None:
        sid = validate_session_id(session_id)
        rows = (
            self._client.table(TABLE)
            .select("*")
            .eq("project_id", project_id)
            .eq("user_id", user_id)
            .eq("session_id", sid)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            return None
        return _row_to_record(rows[0])

    def upsert_session(
        self,
        *,
        user_id: str,
        project_id: str,
        session_id: str,
        payload: PersonalAgentSessionUpsert,
    ) -> dict[str, Any]:
        sid = validate_session_id(session_id)
        existing_rows = (
            self._client.table(TABLE)
            .select("*")
            .eq("project_id", project_id)
            .eq("user_id", user_id)
            .eq("session_id", sid)
            .limit(1)
            .execute()
            .data
            or []
        )
        existing = existing_rows[0] if existing_rows else None
        now_iso = _now_iso()
        incoming_ms = payload.updated_at_ms or _now_ms()

        if existing is not None:
            existing_ms = int(existing.get("updated_at_ms") or 0)
            existing_seq = int(existing.get("next_seq") or 1)
            if existing.get("deleted_at") is not None and incoming_ms <= existing_ms:
                raise HTTPException(410, {"code": "personal_agent_session_deleted"})
            if (
                existing.get("deleted_at") is None
                and existing_ms > incoming_ms
                and existing_seq >= payload.next_seq
            ):
                return _row_to_record(existing)

        row_payload = {
            "project_id": project_id,
            "user_id": user_id,
            "session_id": sid,
            "cli": payload.cli,
            "runtime_id": payload.runtime_id.strip() or f"cloud-byo-{payload.cli}",
            "title": payload.title.strip(),
            "model": payload.model,
            "reasoning_effort": payload.reasoning_effort,
            "provider_sessions": payload.provider_sessions,
            "runs": payload.runs,
            "terminal_state": _derived_terminal_state(payload.runs, payload.terminal_state),
            "next_seq": payload.next_seq,
            "schema_version": payload.version,
            "metadata": payload.metadata,
            "created_at": payload.created_at or (existing.get("created_at") if existing else now_iso) or now_iso,
            "updated_at": payload.updated_at or now_iso,
            "updated_at_ms": incoming_ms,
            "deleted_at": None,
        }
        saved_rows = (
            self._client.table(TABLE)
            .upsert(row_payload, on_conflict="project_id,user_id,session_id")
            .execute()
            .data
            or []
        )
        return _row_to_record(saved_rows[0] if saved_rows else row_payload)

    def delete_session(self, *, user_id: str, project_id: str, session_id: str) -> dict[str, Any]:
        sid = validate_session_id(session_id)
        now_iso = _now_iso()
        now_ms = _now_ms()
        existing_rows = (
            self._client.table(TABLE)
            .select("session_id,cli,runtime_id,created_at")
            .eq("project_id", project_id)
            .eq("user_id", user_id)
            .eq("session_id", sid)
            .limit(1)
            .execute()
            .data
            or []
        )
        if existing_rows:
            (
                self._client.table(TABLE)
                .update(
                    {
                        "deleted_at": now_iso,
                        "updated_at": now_iso,
                        "updated_at_ms": now_ms,
                        "runs": [],
                    }
                )
                .eq("project_id", project_id)
                .eq("user_id", user_id)
                .eq("session_id", sid)
                .execute()
            )
        else:
            # Record a tombstone even if the session was never synced before delete.
            self._client.table(TABLE).upsert(
                {
                    "project_id": project_id,
                    "user_id": user_id,
                    "session_id": sid,
                    "cli": "unknown",
                    "runtime_id": "",
                    "title": "",
                    "provider_sessions": {},
                    "runs": [],
                    "next_seq": 1,
                    "schema_version": 1,
                    "metadata": {},
                    "created_at": now_iso,
                    "updated_at": now_iso,
                    "updated_at_ms": now_ms,
                    "deleted_at": now_iso,
                },
                on_conflict="project_id,user_id,session_id",
            ).execute()
        return {"deleted": True, "session_id": sid}


def get_personal_agent_session_store() -> PersonalAgentSessionStore:
    return PersonalAgentSessionStore()
