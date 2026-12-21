"""Bidirectional thread sync helpers: forwarding rules, echo check, attribution. Pure; no I/O."""

from __future__ import annotations

from collections.abc import Collection
from datetime import datetime

from src.platform.chat_apps.words import word
from src.platform.chat_apps.dispatch import clean_label

MAX_PROMPT_PREVIEW = 200


def is_ade_origin(reply: dict) -> bool:
    """True when this reply row tracks a Run started in PuppyOne (ADE), not from IM."""
    payload = reply.get("payload") or {}
    if payload.get("origin") == "ade":
        return True
    return reply.get("run_id") is not None and reply.get("inbox_id") is None


def should_forward(
    thread: dict | None,
    conversation: dict | None,
    run: dict,
    *,
    existing_reply_run_ids: Collection[str] = (),
    existing_inbox_run_ids: Collection[str] = (),
) -> bool:
    """Decide whether a Cloud Agent Run should be forwarded to the linked IM thread.

    Mirrors the SQL filter in ``chat_app_gateway_command('sync_runs')``:
    - thread is linked to ``run['session_id']`` and ``synced`` is True;
    - conversation is active, enabled, and not stopped;
    - run has no existing reply or inbox row (prevents echo);
    - run was created at or after ``thread['synced_at']`` (prevents historical backfill).
    """
    if not thread or not conversation or conversation.get("platform") == "slack":
        return False
    if not thread.get("synced", True):
        return False
    session_id = thread.get("agent_session_id")
    if not session_id or run.get("session_id") != session_id:
        return False
    if (
        conversation.get("state") != "active"
        or not conversation.get("enabled", True)
        or conversation.get("stopped_reason")
    ):
        return False
    run_id = str(run.get("id") or "")
    if not run_id or run_id in existing_reply_run_ids or run_id in existing_inbox_run_ids:
        return False
    synced_at = thread.get("synced_at")
    created_at = run.get("created_at")
    if synced_at and created_at:
        if datetime.fromisoformat(str(created_at)) < datetime.fromisoformat(str(synced_at)):
            return False
    return True


def ade_attribution(sender_name: str | None, prompt: str | None = None, locale: str = "en") -> str:
    """Format the speaker header prepended when an ADE turn is relayed into a chat thread."""
    speaker = word("in_app", locale, speaker=clean_label(sender_name) or word("someone", locale))
    snippet = " ".join((prompt or "").split())
    if len(snippet) > MAX_PROMPT_PREVIEW:
        snippet = snippet[: MAX_PROMPT_PREVIEW - 1].rstrip() + "…"
    if snippet:
        return f"{speaker}{'：' if locale == 'zh' else ': '}{snippet}"
    return speaker


def prepend_attribution(body: str, header: str) -> str:
    """Place the ADE attribution header above the Agent's status or answer."""
    if not header:
        return body
    if not body:
        return header
    return f"{header}\n\n{body}"
