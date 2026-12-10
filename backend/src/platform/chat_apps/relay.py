"""A Run as it is now -> what its one chat message says. Pure; no I/O.

The words are in ``words`` (English original of 09-chat-apps.md "What the Agent
says", and Chinese); each chat speaks its own ``locale``.
"""

from __future__ import annotations

import hashlib
import posixpath
from dataclasses import dataclass, replace
from datetime import datetime, timedelta

from src.platform.chat_apps.ports import Message, Pacing, Step
from src.platform.chat_apps.sync import prepend_attribution
from src.platform.chat_apps.words import NOTICES as COPY_NOTICES
from src.platform.chat_apps.words import notice_text, word
from src.platform.sandbox.platforms import (
    GUEST_PLATFORMS,
    LINUX,
    GuestPlatform,
    guest_platform_for,
)

__all__ = ["NOTICES", "digest", "due", "notice_text", "render", "stop_refusal", "welcome_code"]

ACTIVE = frozenset({"queued", "running", "waiting_approval", "publishing"})
DONE_NOTICE_AFTER = timedelta(seconds=60)
WORKSPACE_PREFIX = f"{LINUX.repo_root}/"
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


def _platform_for_run(run: dict, platform: GuestPlatform | None = None) -> GuestPlatform | None:
    if platform is not None:
        return platform
    binding = run.get("binding")
    if isinstance(binding, dict):
        return guest_platform_for(binding)
    return None


def _strip_workspace_prefix(raw: str, platform: GuestPlatform | None = None) -> str:
    if raw.startswith(WORKSPACE_PREFIX):
        return raw[len(WORKSPACE_PREFIX) :].lstrip("/")
    normalized = raw.replace("\\", "/")
    candidates = (platform,) if platform is not None else tuple(GUEST_PLATFORMS.values())
    for item in candidates:
        repo = item.repo_root.replace("\\", "/").rstrip("/")
        prefix = f"{repo}/"
        if item.path_separator == "\\":
            if normalized.lower().startswith(prefix.lower()):
                return normalized[len(prefix) :].lstrip("/")
        elif normalized.startswith(prefix):
            return normalized[len(prefix) :].lstrip("/")
    return normalized.lstrip("/")


def _is_workspace_root(raw: str, platform: GuestPlatform | None = None) -> bool:
    folder = raw.replace("\\", "/").rstrip("/")
    if folder in _ROOTS:
        return True
    candidates = (platform,) if platform is not None else tuple(GUEST_PLATFORMS.values())
    for item in candidates:
        repo = item.repo_root.replace("\\", "/").rstrip("/")
        parent = posixpath.dirname(repo)
        roots = {repo, parent} if parent else {repo}
        if item.path_separator == "\\":
            if folder.lower() in {r.lower() for r in roots}:
                return True
        elif folder in roots:
            return True
    return False


def _basename(raw: str) -> str:
    return posixpath.basename(raw.replace("\\", "/"))


def changed_files(run: dict, *, platform: GuestPlatform | None = None) -> list[str]:
    """Files the Run changed: the publication's list, else write/edit tool paths."""
    published = (run.get("publication") or {}).get("paths")
    if isinstance(published, list):
        return sorted({str(path) for path in published})
    active = _platform_for_run(run, platform)
    paths = []
    for tool in run.get("tools") or []:
        if tool.get("name") in ("write", "edit") and tool.get("state") not in (
            "rejected",
            "failed",
        ):
            raw = str((tool.get("input") or {}).get("path") or "")
            if raw:
                cleaned = _strip_workspace_prefix(raw, active)
                if cleaned:
                    paths.append(cleaned)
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
        path = _basename(str((tool.get("input") or {}).get("path") or "")) or word("a_file", locale)
        if name == "read":
            return word("reading", locale, path=path)
        if name in ("write", "edit"):
            return word("editing", locale, path=path)
        if name == "bash":
            return word("running", locale)
    return word("working", locale)


#: A tool call's state -> its line in a step list.
_STEP_STATUS = {
    "waiting": "pending",
    "approved": "in_progress",
    "executing": "in_progress",
    "completed": "complete",
    "rejected": "error",
    "failed": "error",
}
_DETAILS_MAX = 160


def _short(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= _DETAILS_MAX else text[: _DETAILS_MAX - 1] + "…"


#: Where the Agent's tools start: listing it is looking through the whole project.
_ROOTS = frozenset({"", ".", posixpath.dirname(LINUX.repo_root), LINUX.repo_root})


def _step_line(
    tool: dict,
    locale: str,
    *,
    platform: GuestPlatform | None = None,
) -> tuple[str, str]:
    """A tool call as (title, details), worded the same while it runs and after."""
    name = str(tool.get("name") or "")
    data = tool.get("input") or {}
    path = _basename(str(data.get("path") or "")) or word("a_file", locale)
    if name == "ls":
        raw_folder = str(data.get("path") or "")
        if _is_workspace_root(raw_folder, platform):
            return word("step_list_all", locale), ""
        folder = raw_folder.replace("\\", "/").rstrip("/")
        return word("step_list", locale, path=posixpath.basename(folder)), ""
    if name in ("grep", "find"):
        pattern = _short(str(data.get("pattern") or data.get("query") or "")) or "?"
        raw_where = str(data.get("path") or "")
        where = raw_where.replace("\\", "/").rstrip("/")
        found = word("step_search" if name == "grep" else "step_find", locale, pattern=pattern)
        return found, ("" if _is_workspace_root(raw_where, platform) else posixpath.basename(where))
    if name == "read":
        return word("step_read", locale, path=path), ""
    if name == "write":
        return word("step_write", locale, path=path), ""
    if name == "edit":
        return word("step_edit", locale, path=path), ""
    if name == "bash":
        return word("step_run", locale), _short(str(data.get("command") or ""))
    target = data.get("path") or data.get("pattern") or data.get("query") or ""
    return word("step_tool", locale, name=name or "?"), _short(str(target))


def steps(
    tools: list[dict],
    state: str,
    locale: str,
    notes: dict[str, str],
    *,
    platform: GuestPlatform | None = None,
) -> tuple[Step, ...]:
    """The Run's tool calls as a step list. A step the Run left unfinished
    ends complete when it succeeded and as an error otherwise; ``notes`` adds
    a second line to a step by call id (why it waits, who denied it)."""
    ended = state not in ACTIVE
    found = []
    for index, tool in enumerate(tools):
        status = _STEP_STATUS.get(str(tool.get("state")), "in_progress")
        if ended and status in ("pending", "in_progress"):
            status = "complete" if state == "succeeded" else "error"
        title, details = _step_line(tool, locale, platform=platform)
        call = str(tool.get("call_id") or f"step-{index}")
        found.append(Step(call, title, status, notes.get(call) or details))
    return tuple(found)


def steps_title(state: str, count: int, locale: str) -> str:
    if state in ACTIVE:
        return word("working", locale)
    return word("steps_one", locale) if count == 1 else word("steps_many", locale, count=count)


@dataclass(frozen=True)
class Render:
    message: Message
    finished: bool
    #: Runtime minutes this Run used (counted against the chat's daily limit).
    units: int = 0
    #: Say "Done · {asker}" in a new message (edits notify nobody).
    done_notice: bool = False
    #: Which words that new message says: done, or that it did not finish.
    notice_word: str = "done_notice"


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
    platform: GuestPlatform | None = None,
) -> Render:
    """``approvals``: the owner can approve right in this chat (Slack buttons)."""
    active_platform = _platform_for_run(run, platform)
    state = run["state"]
    snapshot = run.get("snapshot") or {}
    tools = run.get("tools") or []
    text = (snapshot.get("text") or "").strip()
    files = changed_files(run, platform=active_platform)
    tail = word("open", locale)
    # Why a step waits or failed, said on its own line in a step list.
    notes: dict[str, str] = {}
    for tool in tools:
        if tool.get("state") == "rejected" and tool.get("call_id"):
            notes[str(tool["call_id"])] = word("denied", locale, owner=owner)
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
            if waiting.get("call_id") and not approval:
                # Nowhere to press Approve here: the step itself says where.
                notes[str(waiting["call_id"])] = _short(raw_body)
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
                **_step_list(pacing, tools, state, locale, notes, platform=active_platform),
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
    elif code == "ai_balance_insufficient":
        body = notice_text("no_credit", locale, name=owner)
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
        Message(
            truncate(body, pacing, tail),
            open_url=open_url,
            final=True,
            **_step_list(pacing, tools, state, locale, notes, platform=active_platform),
        ),
        True,
        units=max(1, -(-int(seconds) // 60)),
        done_notice=(ended - started) > DONE_NOTICE_AFTER and not attribution,
        # A Run that ended any other way must not be announced as done.
        notice_word="done_notice" if state == "succeeded" else "ended_notice",
    )


def _step_list(
    pacing: Pacing,
    tools: list[dict],
    state: str,
    locale: str,
    notes: dict[str, str],
    *,
    platform: GuestPlatform | None = None,
) -> dict:
    """The step list, for a platform that shows one."""
    if not pacing.steps:
        return {}
    found = steps(tools, state, locale, notes, platform=platform)
    return {"steps": found, "steps_title": steps_title(state, len(found), locale)}


def digest(message: Message) -> str:
    # Without a step list the digest is what it always was, so nothing in
    # flight is sent again after a deploy.
    raw = "\x1f".join(
        str(part)
        for part in (
            message.text,
            message.stop_reply_id,
            message.open_url,
            message.final,
            *((message.approval,) if message.approval else ()),
            *((message.steps_title,) if message.steps_title is not None else ()),
            *(f"{s.id}\x1e{s.status}\x1e{s.title}\x1e{s.details}" for s in message.steps),
        )
    )
    return hashlib.sha256(raw.encode()).hexdigest()


def due(last_edit: datetime | None, pacing: Pacing, now: datetime, final: bool) -> bool:
    """Edit now? Final messages go out at once; progress waits for the platform's pace."""
    if final or last_edit is None:
        return True
    return (now - last_edit).total_seconds() >= pacing.min_edit_seconds
