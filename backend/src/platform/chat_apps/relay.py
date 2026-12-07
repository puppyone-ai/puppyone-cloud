"""A Run as it is now -> what its one chat message says. Pure; no I/O.

The words are in ``words`` (English original of 09-chat-apps.md "What the Agent
says", and Chinese); each chat speaks its own ``locale``.
"""

from __future__ import annotations

import hashlib
import posixpath
from dataclasses import dataclass, replace
from datetime import datetime, timedelta

from src.platform.chat_apps.words import NOTICES as COPY_NOTICES
from src.platform.chat_apps.words import notice_text, word
from src.platform.chat_apps.ports import Message, Pacing
from src.platform.chat_apps.sync import prepend_attribution

__all__ = ["NOTICES", "notice_text", "render", "digest", "due", "welcome_code", "stop_refusal"]

ACTIVE = frozenset({"queued", "running", "waiting_approval", "publishing"})
DONE_NOTICE_AFTER = timedelta(seconds=60)
WORKSPACE_PREFIX = "/workspace/repo/"
FAILED_GIVE_UP = 5

#: The English notices, kept under their old name.
NOTICES = COPY_NOTICES["en"]


def knock_refusal(platform: str, result: dict) -> str:
    """Why a code from a link or a typed code did not knock: Telegram's code
    rides in a link (QR or button), WeCom's is typed."""
    if result.get("reason") == "already_connected":
        return "already_added"
    return "link_expired" if platform == "telegram" else "code_expired"


def welcome_code(platform: str, chat_kind: str) -> str:
    """The hello that says how to ask: every message in a direct chat; in a
    group a mention, and on Telegram a reply too. A Slack channel gets a card:
    where it works, how to call it, who may, who approves."""
    if chat_kind == "dm":
        return "welcome_dm"
    return {"telegram": "welcome_telegram", "slack": "welcome_slack_card"}.get(platform, "welcome")


def welcome_values(conversation: dict, names: dict, *, thread_replies: bool) -> dict[str, str]:
    """The card's blanks: who may ask, and how a thread continues."""
    locale = conversation.get("locale")
    who = {"members": "who_members", "anyone": "who_anyone"}.get(
        conversation.get("who_can_ask") or "owner", "who_owner"
    )
    return {
        "who": notice_text(who, locale, name=names.get("name") or ""),
        "thread_line": notice_text(
            "thread_line_reply" if thread_replies else "thread_line_mention", locale
        ),
        "project": conversation.get("project_name") or "PuppyOne",
    }


def stop_refusal(asker: str, owner: str, locale: str | None = "en") -> str:
    """Who may press Stop, naming one person once when the asker owns the chat."""
    if asker == owner:
        return notice_text("not_your_stop_one", locale, name=owner)
    return notice_text("not_your_stop", locale, asker=asker, name=owner)


def changed_files(run: dict) -> list[str]:
    """Files the Run changed: the publication's list, else write/edit tool paths."""
    published = (run.get("publication") or {}).get("paths")
    if isinstance(published, list):
        return sorted({str(path) for path in published})
    paths = []
    for tool in run.get("tools") or []:
        if tool.get("name") in ("write", "edit") and tool.get("state") not in (
            "rejected",
            "failed",
        ):
            path = str((tool.get("input") or {}).get("path") or "")
            if path.startswith(WORKSPACE_PREFIX):
                path = path[len(WORKSPACE_PREFIX) :]
            if path:
                paths.append(path.lstrip("/"))
    return sorted(set(paths))


def _changed_line(files: list[str], prefix: str) -> str:
    return f"{prefix}: " + ", ".join(files) if files else ""


def _what(tool: dict) -> str:
    data = tool.get("input") or {}
    target = data.get("command") or data.get("path") or ""
    return f"{tool.get('name')} {target}".strip()[:200]


def _step(tools: list[dict], locale: str = "en") -> str:
    for tool in reversed(tools):
        name = tool.get("name")
        path = posixpath.basename(str((tool.get("input") or {}).get("path") or "")) or word(
            "a_file", locale
        )
        if name == "read":
            return word("reading", locale, path=path)
        if name in ("write", "edit"):
            return word("editing", locale, path=path)
        if name == "bash":
            return word("running", locale)
    return word("working", locale)


@dataclass(frozen=True)
class Render:
    message: Message
    finished: bool
    #: Runtime minutes this Run used (counted against the chat's daily limit).
    units: int = 0
    #: Say "Done · {asker}" in a new message (edits notify nobody).
    done_notice: bool = False


def truncate(text: str, pacing: Pacing, tail: str) -> str:
    budget = pacing.max_text - len(tail) - 2
    if pacing.bytes_limit:
        raw = text.encode()
        if len(raw) + len(tail.encode()) + 2 <= pacing.max_text:
            return text
        return raw[: max(0, budget - len(tail.encode()) + len(tail))].decode(errors="ignore") + "…"
    return text if len(text) <= budget else text[: max(0, budget - 1)] + "…"


def render(
    run: dict,
    *,
    reply_id: str,
    owner: str,
    asker: str,
    open_url: str,
    pacing: Pacing,
    now: datetime,
    follow_up: str = "",
    attribution: str = "",
    locale: str = "en",
    approvals: bool = False,
) -> Render:
    """``approvals``: the owner can approve right in this chat (Slack buttons)."""
    state = run["state"]
    snapshot = run.get("snapshot") or {}
    tools = run.get("tools") or []
    text = (snapshot.get("text") or "").strip()
    files = changed_files(run)
    tail = word("open", locale)
    if state in ACTIVE:
        approval = None
        if state == "waiting_approval":
            waiting = next((t for t in reversed(tools) if t.get("state") == "waiting"), {})
            if approvals and waiting.get("call_id"):
                approval = (reply_id, str(waiting["call_id"]))
            raw_body = word(
                "approve_here" if approval else "approve_in_app",
                locale,
                owner=owner,
                what=_what(waiting),
            )
        elif state == "queued":
            raw_body = word("starting", locale)
        else:
            last = tools[-1] if tools else {}
            if last.get("state") == "rejected":
                raw_body = word("denied", locale, owner=owner)
            else:
                raw_body = text or _step(tools, locale)
        status = raw_body != text
        body = prepend_attribution(raw_body, attribution)
        return Render(
            Message(
                truncate(body, pacing, tail),
                stop_reply_id=reply_id,
                status=status,
                approval=approval,
            ),
            False,
        )

    code = snapshot.get("code")
    if state == "succeeded":
        line = _changed_line(
            files,
            word("changed_one", locale)
            if len(files) == 1
            else word("changed_many", locale, count=len(files)),
        )
        body = "\n\n".join(part for part in (text or word("done", locale), line) if part)
    elif state == "stopped" and code == "approval_expired":
        body = word("approval_expired", locale)
    elif state == "stopped":
        body = word("stopped", locale) + (
            " " + _changed_line(files, word("changed_so_far", locale)) if files else ""
        )
    elif state == "outcome_unknown":
        body = word("lost", locale)
    elif code == "runtime_credit_unavailable":
        body = notice_text("no_hours", locale, name=owner)
    elif files:
        body = word("partway", locale) + " " + _changed_line(files, word("changed_so_far", locale))
    else:
        body = notice_text("failed", locale)
    body = prepend_attribution(body, attribution)
    started = datetime.fromisoformat(run["created_at"])
    ended = datetime.fromisoformat(run.get("updated_at") or run["created_at"])
    seconds = max(0.0, (ended - started).total_seconds())
    if follow_up and state == "succeeded":
        # Below the answer and within the platform's limit; cut the answer, not this.
        body = truncate(body, replace(pacing, max_text=pacing.max_text - len(follow_up) - 2), tail)
        body = f"{body}\n\n{follow_up}"
    return Render(
        Message(truncate(body, pacing, tail), open_url=open_url, final=True),
        True,
        units=max(1, -(-int(seconds) // 60)),
        done_notice=(ended - started) > DONE_NOTICE_AFTER and not attribution,
    )


def digest(message: Message) -> str:
    raw = "\x1f".join(
        str(part)
        for part in (
            message.text,
            message.stop_reply_id,
            message.open_url,
            message.final,
            *((message.approval,) if message.approval else ()),
        )
    )
    return hashlib.sha256(raw.encode()).hexdigest()


def due(last_edit: datetime | None, pacing: Pacing, now: datetime, final: bool) -> bool:
    """Edit now? Final messages go out at once; progress waits for the platform's pace."""
    if final or last_edit is None:
        return True
    return (now - last_edit).total_seconds() >= pacing.min_edit_seconds
