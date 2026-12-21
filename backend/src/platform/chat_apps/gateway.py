"""Run with python -m src.platform.chat_apps.gateway (SERVICE_ROLE=chat_gateway).

Three loops, written like the agent worker: the database decides, this process
only holds leases.

- inbox: claim one stored event, decide (``dispatch``), act, finish it;
- replies: claim one chat message that follows a Run (or a one-line notice),
  read the Run, edit the message at the platform's pace (``relay``);
- WeCom: hold the long connection of each bot whose lease we own.

On SIGTERM it stops claiming and returns its leases; a successor continues from
the database and edits the same messages. Blocking calls go through run_blocking.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import signal
import socket
import time
import uuid
from collections import Counter
from contextlib import suppress
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException

from src.infra.execution.runner import run_blocking
from src.platform.agent.host_runner import MAX_IMAGE_ATTACHMENT_BYTES, HostTurnRequest
from src.platform.chat_apps import codes, credentials
from src.platform.chat_apps.words import word
from src.platform.chat_apps.dispatch import decide, thread_key
from src.platform.chat_apps.media import (
    encode_image_attachment,
    extract_last_screenshot,
    unsupported_files_notice,
)
from src.platform.chat_apps.ports import (
    AttachmentRef,
    Inbound,
    Message,
    MessageGone,
    NotHere,
    PlatformError,
    RateLimited,
    Sent,
    Target,
)
from src.platform.chat_apps.relay import (
    FAILED_GIVE_UP,
    digest,
    due,
    knock_refusal,
    notice_text,
    render,
    stop_refusal,
    welcome_code,
    welcome_values,
)
from src.platform.chat_apps.sync import ade_attribution, is_ade_origin
from src.platform.chat_apps.repository import ChatAppRepository, StaleFence

logger = logging.getLogger(__name__)


def chat_name(platform: str, payload: dict, asker: str | None) -> str:
    """What a knocking chat is called until someone renames it: its own title,
    the person for a direct chat, or the app's word for a group it cannot read."""
    if payload.get("chat_title"):
        return payload["chat_title"]
    if platform == "wecom":
        # WeCom gives no names, only (often encrypted) user ids.
        return "WeCom direct message" if payload.get("chat_kind") == "dm" else "WeCom group"
    if payload.get("chat_kind") == "dm":
        return asker or "Direct message"
    return "Chat"


#: A Slack Approve press maps to one decision id per tool call, so a redelivered
#: press is the same decision and a second, different press is a conflict.
APPROVAL_NAMESPACE = uuid.UUID("0b8f3a52-6f0e-4b8a-9d55-2f1f7c6a9e41")
#: Slack delivers thread replies without a mention only with these scopes.
THREAD_HISTORY_SCOPES = frozenset({"channels:history", "groups:history"})

LEASE_SECONDS = 30
MAX_HOST_READ_FAILURES = 8
STATS_INTERVAL_SECONDS = 60
SCRUB_INTERVAL_SECONDS = 3600
IDLE_SECONDS = 1.0
MAX_INBOX_ATTEMPTS = 5
PREWAKE_SECONDS = 60.0


def _now() -> datetime:
    return datetime.now(UTC)


def _parse(value: str | None) -> datetime | None:
    return datetime.fromisoformat(value) if value else None


def thread_replies(conversation: dict | None) -> bool:
    """Whether people can continue a Slack thread without mentioning the Agent."""
    scopes = set((conversation or {}).get("granted_scopes") or ())
    return (conversation or {}).get("platform") == "slack" and THREAD_HISTORY_SCOPES <= scopes


class Gateway:
    def __init__(
        self,
        repository,
        agents,
        platforms,
        entitlements=None,
        *,
        worker=None,
        web_origin="",
        clock=_now,
        mentions=None,
        max_wecom=200,
        prewake=None,
    ):
        self.repository = repository
        self.agents = agents
        self.platforms = platforms
        self.entitlements = entitlements
        self.worker = worker or f"chat-gateway-{socket.gethostname()}-{os.getpid()}"
        self.web_origin = web_origin.rstrip("/")
        self.clock = clock
        # Past this, other instances claim the rest instead of one process holding all.
        self.max_wecom = max_wecom
        # Wake the project's workspace while the question is admitted: resuming a
        # paused machine is the slow part of the first answer. Async (user, project).
        self.prewake = prewake
        self._woken: dict[tuple[str, str], float] = {}
        self._wakes: set[asyncio.Task] = set()
        # How people mention the bot in each app (Telegram: the bot's username).
        self.mentions = {"slack": "@PuppyOne", "wecom": "@PuppyOne", **(mentions or {})}
        self.stats: Counter[str] = Counter()

    # --- database -------------------------------------------------------
    async def _db(self, action: str, **payload):
        return await run_blocking(self.repository.gateway, action, self.worker, **payload)

    async def _call_agent(self, method: str, *args, **kwargs):
        async_fn = getattr(self.agents, f"{method}_async", None)
        target_fn = async_fn if callable(async_fn) else getattr(self.agents, method)
        if "context" in kwargs:
            try:
                sig = inspect.signature(target_fn)
                accepts_context = "context" in sig.parameters
            except (TypeError, ValueError):
                accepts_context = False
            if not accepts_context:
                kwargs = {k: v for k, v in kwargs.items() if k != "context"}
        if callable(async_fn):
            return await async_fn(*args, **kwargs)
        return await run_blocking(target_fn, *args, **kwargs)

    @staticmethod
    def _host_run_context(
        payload: dict | None,
        *,
        project_id: str | None = None,
        session_id: str | None = None,
    ) -> dict | None:
        raw = (payload or {}).get("host_run")
        ctx = dict(raw) if isinstance(raw, dict) else {}
        if project_id and not ctx.get("project_id"):
            ctx["project_id"] = project_id
        if session_id and not ctx.get("session_id"):
            ctx["session_id"] = session_id
        return ctx or None

    async def _target(
        self, conversation: dict | None, inbox: dict | None, thread: dict | None = None
    ):
        source = conversation or {}
        inbox = inbox or {}
        payload = inbox.get("payload") or {}
        connection = source.get("connection_id") or inbox.get("connection_id")
        account, credential = None, None
        if connection:
            row = await self._db("connection", id=connection, with_secret=True)
            if row:
                account = row["external_id"]
                credential = credentials.unseal(row["secret"]) if row.get("secret") else None
        return Target(
            platform=source.get("platform") or inbox["platform"],
            external_chat_id=source.get("external_chat_id") or inbox["external_chat_id"],
            chat_kind=source.get("chat_kind") or payload.get("chat_kind") or "group",
            connection_id=connection,
            account_id=account,
            credential=credential,
            external_thread_key=(thread or {}).get("external_thread_key")
            or inbox.get("external_thread_key"),
            reply_to=inbox.get("message_id") or payload.get("message_id"),
            asker_external_id=inbox.get("asker_external_id"),
            asker_label=inbox.get("asker_label"),
            via=inbox.get("via") or "message",
            locale=source.get("locale") or "en",
            handle={
                key: (inbox.get(key) or payload.get(key))
                for key in (
                    "guest_query_id",
                    "callback_query_id",
                    "response_url",
                    "req_id",
                    "message_id",
                )
                if inbox.get(key) or payload.get(key)
            },
        )

    def _open_url(self, project: str, session: str | None) -> str:
        url = f"{self.web_origin}/open/projects/{project}"
        return url + (f"?session={session}" if session else "")

    async def _while_leased(self, kind, row, work):
        """Keep the fence during cold starts and reconnects, not just during sends.

        A failed renewal must stop this worker. The same deterministic request
        id is reused if the next worker has to recover a Host receipt.
        """
        task = asyncio.create_task(work)
        try:
            while not task.done():
                done, _ = await asyncio.wait({task}, timeout=LEASE_SECONDS / 3)
                if not done:
                    await self._db(
                        "renew_lease", kind=kind, id=row["id"], fence=row["fence"],
                        lease_seconds=LEASE_SECONDS,
                    )
            return await task
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    # --- inbox ----------------------------------------------------------
    async def inbox_once(self) -> bool:
        row = await self._db("claim_inbox", lease_seconds=LEASE_SECONDS)
        if not row:
            return False
        self.stats["claimed"] += 1
        try:
            await self._while_leased("inbox", row, self._handle(row))
        except StaleFence:
            self.stats["stale"] += 1
        except Exception:
            logger.exception("chat_app_inbox_failed", extra={"chat_app": {"inbox": row["id"]}})
            self.stats["failed"] += 1
            # Keep the lease: the row comes back when it expires, not in a hot loop.
            if row["attempts"] >= MAX_INBOX_ATTEMPTS:
                with suppress(Exception):
                    await self._finish(row, "done", "error")
        return True

    async def _finish(self, row, state, outcome, **values):
        if row.get("asker_label") and "asker_label" not in values:
            values["asker_label"] = row["asker_label"]
        await self._db(
            "finish_inbox", id=row["id"], fence=row["fence"], state=state, outcome=outcome, **values
        )

    async def _handle(self, row: dict) -> None:
        payload = row.get("payload") or {}
        key = thread_key(row)
        situation = await self._db(
            "context",
            platform=row["platform"],
            connection_id=row.get("connection_id"),
            external_chat_id=row["external_chat_id"],
            external_thread_key=key,
            asker_external_id=row.get("asker_external_id"),
            inbox_id=row["id"],
        )
        conversation = situation.get("conversation")
        if self._needs_person(row, conversation, situation):
            situation = {**situation, "asker_person": await self._person(row, conversation)}
        if self._needs_asker_name(row, conversation):
            asker_name = await self._asker_name(row, conversation)
            if asker_name:
                row = {**row, "asker_label": asker_name}
        decision = decide(row, situation, self.clock())
        platform = self.platforms.get(row["platform"])
        chat = conversation["id"] if conversation else None
        locale = (conversation or {}).get("locale") or "en"
        names = {
            "name": (conversation or {}).get("owner_name") or word("the_owner", locale),
            "workspace": (conversation or {}).get("workspace_name")
            or word("this_workspace", locale),
            "mention": self.mentions.get(row["platform"], "@PuppyOne"),
            "asker": row.get("asker_label") or "",
        }
        action = decision.action
        if action in ("wait", "submit") and platform is not None:
            # Checked, allowed and from someone who may ask: only now wake compute.
            self._wake(conversation)
        if platform is None:
            await self._finish(row, "done", "platform_off")
            return
        if action == "drop":
            await self._finish(row, "done", decision.outcome, conversation_id=chat)
        elif action == "notice":
            target = await self._target(conversation, row)
            text = (
                unsupported_files_notice(
                    decision.values.get("unsupported_names") or (),
                    ignored_images=int(decision.values.get("ignored_images") or 0),
                    locale=locale,
                )
                if decision.notice == "attachments"
                else None
            ) or notice_text(decision.notice, locale, **names)
            await self._say(platform, target, text)
            await self._finish(row, "done", decision.outcome, conversation_id=chat)
        elif action == "knock":
            await self._knock(row, decision, payload)
        elif action == "joined":
            await self._finish(row, "done", decision.outcome)
        elif action == "removed_there":
            await self._db(
                "removed_there",
                platform=row["platform"],
                connection_id=row.get("connection_id"),
                external_chat_id=row["external_chat_id"],
            )
            await self._finish(row, "done", decision.outcome)
        elif action == "revoke":
            await self._db(
                "revoke_connection", platform=row["platform"], external_id=payload.get("account_id")
            )
            await self._finish(row, "done", decision.outcome)
        elif action == "stop":
            await self._stop(platform, row, decision.values.get("reply_id"))
            await self._finish(row, "done", decision.outcome)
        elif action == "approve":
            outcome = await self._approve(platform, row, decision.values)
            await self._finish(row, "done", outcome)
        elif action == "new_thread":
            await self._db(
                "thread", conversation_id=chat, external_thread_key=key, reset_session=True
            )
            target = await self._target(conversation, row)
            await self._say(platform, target, notice_text(decision.notice, locale, **names))
            await self._finish(row, "done", decision.outcome, conversation_id=chat)
        elif action in ("unsync", "mute", "unmute"):
            flag_key = decision.values.get("thread_key") or key
            flags = {"synced": False} if action == "unsync" else {"muted": action == "mute"}
            thread = await self._db(
                "thread", conversation_id=chat, external_thread_key=flag_key, **flags
            )
            target = await self._target(conversation, row, thread)
            await self._say(platform, target, notice_text(decision.notice, locale, **names))
            await self._finish(
                row, "done", decision.outcome, conversation_id=chat, thread_id=thread["id"]
            )
        elif action == "wait":
            thread = await self._db("thread", conversation_id=chat, external_thread_key=key)
            sent = await self._say(
                platform,
                await self._target(conversation, row, thread),
                notice_text("queued", locale),
            )
            await self._finish(
                row,
                "waiting",
                decision.outcome,
                conversation_id=chat,
                thread_id=thread["id"],
                reply={"notice_code": "queued", "payload": {"sent": self._sent_json(sent)}},
            )
        elif action == "submit":
            await self._submit(row, conversation, decision, names, platform)

    @staticmethod
    def _needs_person(row: dict, conversation: dict | None, situation: dict) -> bool:
        """A question in a "members" chat from someone other than the owner,
        whose PuppyOne account was not looked up within the day."""
        asker = row.get("asker_external_id")
        return bool(
            conversation
            and row["kind"] == "question"
            and conversation.get("who_can_ask") == "members"
            and (row.get("payload") or {}).get("trust", "member") == "member"
            and asker
            and asker != conversation.get("owner_external_id")
            and situation.get("asker_person") is None
        )

    async def _person(self, row: dict, conversation: dict) -> dict:
        """Ask the chat app for this person's email; the database matches it to a
        confirmed PuppyOne account and remembers the answer for a day."""
        lookup = getattr(self.platforms.get(row["platform"]), "user_email", None)
        if lookup is None:
            return {"member": False}
        try:
            email = await lookup(await self._target(conversation, row), row["asker_external_id"])
        except PlatformError as exc:
            # Not remembered: the next question looks again.
            logger.info("chat_app_person_lookup_failed", extra={"chat_app": {"error": str(exc)[:200]}})
            return {"member": False}
        self.stats["people_looked_up"] += 1
        return await self._db(
            "person",
            conversation_id=conversation["id"],
            external_user_id=row["asker_external_id"],
            email=email,
        )

    @staticmethod
    def _needs_asker_name(row: dict, conversation: dict | None) -> bool:
        """A Slack message/mention carries only user id; resolve a display name
        when the chat is active so the prompt header and ADE show who asked."""
        return bool(
            conversation
            and conversation.get("state") == "active"
            and conversation.get("enabled", True)
            and not conversation.get("stopped_reason")
            and row["kind"] == "question"
            and not row.get("asker_label")
            and row.get("asker_external_id")
            and (row.get("payload") or {}).get("trust", "member") == "member"
        )

    async def _asker_name(self, row: dict, conversation: dict) -> str | None:
        lookup = getattr(self.platforms.get(row["platform"]), "user_name", None)
        if lookup is None:
            return None
        try:
            name = await lookup(await self._target(conversation, row), row["asker_external_id"])
        except Exception as exc:
            logger.info(
                "chat_app_asker_name_failed", extra={"chat_app": {"error": str(exc)[:200]}}
            )
            return None
        return name.strip() if isinstance(name, str) and name.strip() else None

    def _wake(self, conversation) -> None:
        """Resume the owner's Personal Agent VM in the background, once a minute per (owner, project)."""
        if self.prewake is None or not conversation:
            return
        owner, project = conversation["owner_user_id"], conversation["project_id"]
        key, now = (owner, project), time.monotonic()
        if now - self._woken.get(key, -PREWAKE_SECONDS) < PREWAKE_SECONDS:
            return
        self._woken[key] = now

        async def wake():
            try:
                await self.prewake(owner, project)
                self.stats["prewoken"] += 1
            except Exception:
                # Only a head start: the Run opens the workspace itself anyway.
                self.stats["prewake_failed"] += 1
                logger.info("chat_app_prewake_failed", extra={"chat_app": {"project": project}})

        task = asyncio.create_task(wake())
        self._wakes.add(task)
        task.add_done_callback(self._wakes.discard)

    async def _say(self, platform, target, text, *, button=None) -> Sent | None:
        try:
            return await platform.send(target, Message(text, button=button, final=True))
        except PlatformError:
            self.stats["send_failed"] += 1
            return None

    @staticmethod
    def _sent_json(sent: Sent | None) -> dict | None:
        return None if sent is None else {"message_id": sent.message_id, "ref": sent.ref}

    async def _knock(self, row, decision, payload) -> None:
        code = decision.values.get("code")
        owner = decision.values.get("owner") or row.get("asker_external_id")
        name = chat_name(row["platform"], payload, row.get("asker_label"))
        # Slack's join event names no channel; ask Slack what it is called.
        lookup = getattr(self.platforms.get(row["platform"]), "chat_title", None)
        if lookup is not None and not payload.get("chat_title"):
            name = await lookup(await self._target(None, row)) or name
        result = await self._db(
            "knock",
            platform=row["platform"],
            connection_id=row.get("connection_id"),
            code_hash=codes.code_hash(code) if code else None,
            external_chat_id=row["external_chat_id"],
            chat_kind=payload.get("chat_kind") or "group",
            display_name=name,
            knock_hint=code if row["platform"] == "wecom" else None,
            owner_external_id=owner,
        )
        platform = self.platforms.get(row["platform"])
        reason = result.get("reason")
        if not result.get("knocked") and platform is not None:
            if code:
                # A scanned QR or a typed code that no longer works must not look ignored.
                await self._say(
                    platform,
                    await self._target(None, row),
                    notice_text(knock_refusal(row["platform"], result)),
                )
            elif reason in ("no_wait", "not_installer"):
                # Slack: the invite came while nobody waited for it in PuppyOne, or
                # from someone other than the person who installed it there.
                await self._say(
                    platform, await self._target(None, row), notice_text("not_connected")
                )
        await self._finish(
            row,
            "done",
            "knocked" if result.get("knocked") else "no_knock",
            conversation_id=result.get("conversation_id"),
        )

    async def _stop(self, platform, row, reply_id) -> None:
        info = await self._db("reply_info", id=reply_id, clicker=row.get("asker_external_id"))
        if not info or not info.get("run_id"):
            return
        locale = info.get("locale") or "en"
        # A WeCom Stop card cannot change on its own: it changes when pressed.
        settle = getattr(platform, "settle_stop", None)
        target = await self._target(None, row)
        if info.get("state") == "done":
            if settle is not None:
                with suppress(PlatformError):
                    await settle(target, reply_id, notice_text("finished", locale))
            return
        clicker = row.get("asker_external_id")
        allowed = clicker and clicker in (
            info.get("asker_external_id"),
            info.get("owner_external_id"),
        )
        if not allowed:
            text = stop_refusal(
                info.get("asker_label") or "the asker",
                info.get("owner_name") or word("the_owner", locale),
                locale,
            )
            with suppress(PlatformError):
                await platform.notify(target, text)
            return
        host_ctx = self._host_run_context(
            info.get("payload"),
            project_id=info.get("project_id"),
            session_id=info.get("agent_session_id"),
        )
        try:
            await self._call_agent(
                "command", info["owner_user_id"], info["run_id"], "stop", context=host_ctx
            )
        except HTTPException:
            logger.info("chat_app_stop_refused", extra={"chat_app": {"reply": reply_id}})
            if settle is not None:
                with suppress(PlatformError):
                    await settle(target, reply_id, notice_text("finished", locale))
            return
        if settle is not None:
            with suppress(PlatformError):
                await settle(target, reply_id, notice_text("stopping", locale))
        # A Telegram button press spins until it is answered; the message
        # itself changes to "Stopped" on the next relay.
        elif target.handle.get("callback_query_id"):
            with suppress(PlatformError):
                await platform.notify(target, notice_text("stopping", locale))

    async def _approve(self, platform, row, values) -> str:
        """Approve or Deny pressed in the chat. Only the owner decides: the Run is
        theirs and runs on their computer. Anyone else is told, only to them."""
        info = await self._db("reply_info", id=values["reply_id"])
        if not info or not info.get("run_id"):
            return "approval_gone"
        locale = info.get("locale") or "en"
        target = await self._target(None, row)
        clicker = row.get("asker_external_id")
        if not clicker or clicker != info.get("owner_external_id"):
            owner = info.get("owner_name") or word("the_owner", locale)
            with suppress(PlatformError):
                await platform.notify(target, notice_text("not_your_approval", locale, name=owner))
            return "approval_not_owner"
        decision = uuid.uuid5(APPROVAL_NAMESPACE, f"{info['run_id']}:{values['call_id']}")
        host_ctx = self._host_run_context(
            info.get("payload"),
            project_id=info.get("project_id"),
            session_id=info.get("agent_session_id"),
        )
        try:
            await self._call_agent(
                "command",
                info["owner_user_id"],
                info["run_id"],
                "approve",
                call=values["call_id"],
                decision=str(decision),
                allow=bool(values["allow"]),
                context=host_ctx,
            )
        except HTTPException:
            # Decided already (here or in PuppyOne), or the Run moved on.
            with suppress(PlatformError):
                await platform.notify(target, notice_text("approval_gone", locale))
            return "approval_gone"
        self.stats["approved" if values["allow"] else "denied"] += 1
        return "approved" if values["allow"] else "denied"

    async def _submit(self, row, conversation, decision, names, platform) -> None:
        values = decision.values
        if self.entitlements is not None:
            await run_blocking(
                self.entitlements.observe_feature,
                conversation["org_id"],
                f"chat_app.{row['platform']}",
            )
        thread = await self._db(
            "thread",
            conversation_id=conversation["id"],
            external_thread_key=values["thread_key"],
            reset_session=values.get("fresh_session", False),
        )
        existing_session = thread.get("agent_session_id")
        raw_attachments = values.get("attachments") or []
        unsupported_names = list(values.get("unsupported_names") or ())
        ignored_images = int(values.get("ignored_images") or 0)
        encoded_images = []
        missing_scope = False
        target = None
        if raw_attachments or unsupported_names or ignored_images:
            target = await self._target(conversation, row, thread)
        if raw_attachments:
            download = getattr(platform, "download_file", None)
            for item in raw_attachments:
                ref = AttachmentRef(
                    id=str(item.get("id") or ""),
                    name=str(item.get("name") or "image"),
                    mime_type=str(item.get("mime_type") or ""),
                    size=item.get("size"),
                    url=item.get("url"),
                )
                if download is None:
                    unsupported_names.append(ref.name)
                    continue
                try:
                    downloaded = await download(
                        target, ref, max_bytes=MAX_IMAGE_ATTACHMENT_BYTES
                    )
                except PlatformError as exc:
                    if "missing_scope" in str(exc):
                        missing_scope = True
                    else:
                        unsupported_names.append(ref.name)
                    logger.warning(
                        "chat_app_attachment_download_failed",
                        extra={"chat_app": {"platform": row["platform"], "error": str(exc)[:300]}},
                    )
                    continue
                encoded = encode_image_attachment(downloaded)
                if encoded is None:
                    unsupported_names.append(ref.name)
                else:
                    encoded_images.append(encoded)
            if not encoded_images and not values.get("has_user_text", True):
                notice = (
                    notice_text("slack_media_scope", target.locale)
                    if missing_scope
                    else unsupported_files_notice(
                        unsupported_names, ignored_images=ignored_images, locale=target.locale
                    )
                    or notice_text("attachments", target.locale)
                )
                await self._say(platform, target, notice)
                await self._finish(
                    row,
                    "done",
                    "media_scope" if missing_scope else "attachments",
                    conversation_id=conversation["id"],
                    thread_id=thread["id"],
                )
                return
        if missing_scope and target is not None:
            await self._say(platform, target, notice_text("slack_media_scope", target.locale))
        elif (unsupported_names or ignored_images) and target is not None:
            skip_notice = unsupported_files_notice(
                unsupported_names, ignored_images=ignored_images, locale=target.locale
            )
            if skip_notice:
                await self._say(platform, target, skip_notice)
        request = HostTurnRequest(
            project_id=conversation["project_id"],
            session_id=existing_session,
            session_visibility=values.get("session_visibility") if not existing_session else None,
            request_id=values["request_id"],
            prompt=values["prompt"],
            attachments=encoded_images,
        )
        try:
            run = await self._call_agent(
                "submit", conversation["owner_user_id"], request, interactive=True
            )
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            code = detail.get("code")
            notice = (
                "no_host"
                if code == "cloud_computer_no_host"
                else "host_timeout"
                if code == "cloud_computer_host_timeout"
                else "unconfigured"
                if code in ("agent_model_unconfigured", "managed_agent_inference_disabled")
                else "no_hours"
                if code == "runtime_credit_unavailable"
                else "paused"
                if exc.status_code in (401, 403)
                else "failed"
            )
            target = await self._target(conversation, row, thread)
            await self._say(platform, target, notice_text(notice, target.locale, **names))
            await self._finish(
                row,
                "done",
                f"refused:{code or exc.status_code}",
                conversation_id=conversation["id"],
                thread_id=thread["id"],
            )
            return
        # Commit the new session binding and both receipt rows under one fence.
        reply_spec: dict = {"run_id": run["id"]}
        if run.get("host_run"):
            reply_spec["payload"] = {"host_run": run["host_run"]}
        await self._finish(
            row,
            "done",
            "submitted",
            conversation_id=conversation["id"],
            thread_id=thread["id"],
            request_id=values["request_id"],
            agent_session_id=None if existing_session else run["session_id"],
            run_id=run["id"],
            reply=reply_spec,
        )
        self.stats["submitted"] += 1

    # --- replies --------------------------------------------------------
    async def sync_once(self) -> int:
        result = await self._db("sync_runs")
        count = int((result or {}).get("synced") or 0)
        if count:
            self.stats["synced"] += count
        return count

    async def reply_once(self) -> bool:
        if self.platforms.keys() - {"slack"}:
            await self.sync_once()
        claimed = await self._db("claim_reply", lease_seconds=LEASE_SECONDS)
        if not claimed:
            return False
        reply = claimed["reply"]
        try:
            await self._while_leased("reply", reply, self._relay(claimed))
        except StaleFence:
            self.stats["stale"] += 1
        except Exception:
            logger.exception("chat_app_reply_failed", extra={"chat_app": {"reply": reply["id"]}})
            self.stats["failed"] += 1
            with suppress(Exception):
                await self._save(
                    reply,
                    release=True,
                    attempts=reply["attempts"] + 1,
                    next_attempt_at=(self.clock() + timedelta(seconds=5)).isoformat(),
                )
        return True

    async def _save(self, reply, **values):
        return await self._db(
            "save_reply",
            id=reply["id"],
            fence=reply["fence"],
            lease_seconds=LEASE_SECONDS,
            **values,
        )

    async def _relay(self, claimed: dict) -> None:
        reply, conversation = claimed["reply"], claimed["conversation"]
        thread, inbox = claimed.get("thread"), claimed.get("inbox")
        platform = self.platforms.get(conversation["platform"])
        if platform is None:
            await self._save(reply, state="abandoned", release=True)
            return
        if conversation["platform"] == "slack" and reply.get("run_id"):
            # Fail closed even for old jobs queued before the migration. A session
            # link alone is never authority to post an ADE turn to a channel.
            if not (
                inbox and not is_ade_origin(reply)
                and inbox.get("id") == reply.get("inbox_id")
                and inbox.get("platform") == "slack" and inbox.get("kind") == "question"
                and inbox.get("run_id") == reply["run_id"]
                and inbox.get("conversation_id") == conversation["id"]
                and thread and not thread.get("archived")
                and inbox.get("thread_id") == reply.get("thread_id") == thread.get("id")
                and inbox.get("external_chat_id") == conversation["external_chat_id"]
                and inbox.get("connection_id") == conversation.get("connection_id")
                and conversation.get("state") == "active" and conversation.get("enabled")
                and not conversation.get("stopped_reason")
            ):
                await self._save(reply, state="abandoned", release=True)
                return
        target = await self._target(conversation, inbox, thread)
        locale = target.locale
        names = {
            "name": conversation.get("owner_name") or word("the_owner", locale),
            "mention": self.mentions.get(conversation["platform"], "@PuppyOne"),
            "workspace": conversation.get("workspace_name") or "",
        }
        if not reply.get("run_id"):
            await self._notice(platform, target, reply, conversation, names)
            return
        payload = reply.get("payload") or {}
        host_ctx = self._host_run_context(
            payload,
            project_id=conversation.get("project_id"),
            session_id=(thread or {}).get("agent_session_id"),
        )
        try:
            run = await self._call_agent(
                "snapshot", conversation["owner_user_id"], reply["run_id"], context=host_ctx
            )
        except HTTPException as exc:
            # Only retry the read, never resubmit a turn. Revoked access and
            # missing runs are terminal; an offline device may reconnect.
            code = exc.detail.get("code") if isinstance(exc.detail, dict) else None
            transient = exc.status_code in (408, 429) or exc.status_code >= 500 or (
                exc.status_code == 404 and code == "device_unavailable"
            )
            failures = int(payload.get("host_read_failures", 0)) + 1
            if transient and failures <= MAX_HOST_READ_FAILURES:
                await self._save(
                    reply, release=True, payload={"host_read_failures": failures},
                    next_attempt_at=(self.clock() + timedelta(seconds=min(60, 2**failures))).isoformat(),
                )
                return
            await self._save(reply, state="abandoned", release=True)
            return
        if conversation["platform"] == "slack" and (
            run.get("id") != reply["run_id"]
            or not thread or run.get("session_id") != thread.get("agent_session_id")
        ):
            await self._save(reply, state="abandoned", release=True)
            return
        now = self.clock()
        pacing = platform.pacing(target)
        attribution = (
            ade_attribution(run.get("sender_name"), run.get("prompt"), locale)
            if is_ade_origin(reply)
            else ""
        )
        rendered = render(
            run,
            reply_id=reply["id"],
            owner=names["name"],
            asker=(inbox or {}).get("asker_label") or "",
            open_url=self._open_url(conversation["project_id"], run.get("session_id")),
            pacing=pacing,
            now=now,
            follow_up=notice_text(
                "continue_slack_reply" if thread_replies(conversation) else "continue_slack",
                locale,
                mention=names["mention"],
            )
            if conversation["platform"] == "slack" and conversation["chat_kind"] != "dm"
            else "",
            attribution=attribution,
            locale=locale,
            # Slack shows Approve / Deny to the owner, whose Slack account is known.
            approvals=conversation["platform"] == "slack"
            and bool(conversation.get("owner_external_id")),
        )
        next_host_run = None if rendered.finished else run.get("host_run")
        host_run_patch = (
            {"host_run": next_host_run}
            if ("host_run" in run or (rendered.finished and "host_run" in payload))
            else {}
        )
        if payload.get("host_read_failures"):
            host_run_patch["host_read_failures"] = 0
        sent_json = payload.get("sent")
        last_edit = _parse(payload.get("edited_at"))
        fingerprint = digest(rendered.message)
        later = (now + timedelta(seconds=max(1.0, pacing.min_edit_seconds))).isoformat()
        stale = (
            pacing.keepalive_seconds is not None
            and last_edit is not None
            and (now - last_edit).total_seconds() >= pacing.keepalive_seconds
        )
        if fingerprint == reply.get("rendered_digest") and not rendered.finished and not stale:
            save_kwargs: dict = {"release": True, "next_attempt_at": later}
            if any(payload.get(k) != v for k, v in host_run_patch.items()):
                save_kwargs["payload"] = {**payload, **host_run_patch}
            await self._save(reply, **save_kwargs)
            return
        if not due(last_edit, pacing, now, rendered.finished):
            save_kwargs = {"release": True, "next_attempt_at": later}
            if any(payload.get(k) != v for k, v in host_run_patch.items()):
                save_kwargs["payload"] = {**payload, **host_run_patch}
            await self._save(reply, **save_kwargs)
            return

        async def verify_delivery() -> None:
            if conversation["platform"] == "slack":
                await self._db(
                    "renew_lease", kind="reply", id=reply["id"], fence=reply["fence"],
                    lease_seconds=LEASE_SECONDS, slack_run_id=run["id"],
                    owner_user_id=conversation["owner_user_id"], session_id=run["session_id"],
                )

        try:
            await verify_delivery()
            sent = (
                None
                if sent_json is None
                else Sent(sent_json.get("message_id"), sent_json.get("ref") or {})
            )
            try:
                sent = await (
                    platform.edit(target, sent, rendered.message)
                    if sent
                    else platform.send(target, rendered.message)
                )
            except MessageGone:
                await verify_delivery()
                sent = await platform.send(target, rendered.message)
        except NotHere:
            await self._save(reply, release=True, next_attempt_at=later)
            return
        except RateLimited as exc:
            self.stats["rate_limited"] += 1
            await self._save(
                reply,
                release=True,
                next_attempt_at=(now + timedelta(seconds=exc.retry_after)).isoformat(),
            )
            return
        except PlatformError as exc:
            self.stats["send_failed"] += 1
            attempts = reply["attempts"] + 1
            # A failed edit is retried; only a final that never lands is given up.
            give_up = rendered.finished and attempts >= FAILED_GIVE_UP
            if give_up:
                logger.warning(
                    "chat_app_final_undelivered",
                    extra={"chat_app": {"reply": reply["id"], "error": str(exc)[:300]}},
                )
            await self._save(
                reply,
                release=True,
                attempts=attempts,
                state="abandoned" if give_up else None,
                next_attempt_at=(now + timedelta(seconds=min(60, 2**attempts))).isoformat(),
            )
            return
        values = {
            "payload": {
                **payload,
                **host_run_patch,
                "sent": self._sent_json(sent),
                "edited_at": now.isoformat(),
            },
            "rendered_digest": fingerprint,
            "external_message_id": sent.message_id,
            "attempts": 0,
        }
        if rendered.finished:
            if (
                run.get("state") == "succeeded"
                and not payload.get("screenshot_sent")
                and hasattr(platform, "upload_image")
            ):
                shot = extract_last_screenshot(run)
                if shot is not None:
                    try:
                        await verify_delivery()
                        await platform.upload_image(
                            target,
                            filename=shot.name,
                            mime_type=shot.mime_type,
                            data=shot.data,
                        )
                        values["payload"]["screenshot_sent"] = True
                    except PlatformError as exc:
                        logger.warning(
                            "chat_app_screenshot_upload_failed",
                            extra={"chat_app": {"reply": reply["id"], "error": str(exc)[:300]}},
                        )
            if rendered.done_notice and not reply.get("done_notice_sent") and target.via != "guest":
                await verify_delivery()
                with suppress(PlatformError):
                    asker = (inbox or {}).get("asker_label") or ""
                    await platform.send(
                        target,
                        Message(
                            word(rendered.notice_word, locale, asker=asker).strip(" ·"),
                            final=True,  # one whole message, never an open stream
                            mention=target.asker_external_id,
                        ),
                    )
                values["done_notice_sent"] = True
            await self._save(reply, state="done", units=rendered.units, release=True, **values)
            self.stats["finished"] += 1
            return
        await self._save(reply, release=True, next_attempt_at=later, **values)

    async def _notice(self, platform, target, reply, conversation, names) -> None:
        code = reply["notice_code"]
        button = None
        if code == "welcome":
            code = welcome_code(conversation["platform"], conversation["chat_kind"])
            if code == "welcome_slack_card":
                names = {
                    **names,
                    **welcome_values(
                        conversation, names, thread_replies=thread_replies(conversation)
                    ),
                }
                button = (
                    word("open", target.locale),
                    self._open_url(conversation["project_id"], None),
                )
        try:
            # A notice is whole at once: no draft, no open stream.
            await platform.send(
                target,
                Message(notice_text(code, target.locale, **names), final=True, button=button),
            )
            if reply["notice_code"] == "removed":
                with suppress(PlatformError):
                    await platform.leave(target)
        except (NotHere, RateLimited) as exc:
            wait = exc.retry_after if isinstance(exc, RateLimited) else 2
            await self._save(
                reply,
                release=True,
                next_attempt_at=(self.clock() + timedelta(seconds=wait)).isoformat(),
            )
            return
        except PlatformError:
            attempts = reply["attempts"] + 1
            await self._save(
                reply,
                release=True,
                attempts=attempts,
                state="abandoned" if attempts >= FAILED_GIVE_UP else None,
                next_attempt_at=(self.clock() + timedelta(seconds=2**attempts)).isoformat(),
            )
            return
        await self._save(reply, state="done", release=True)

    # --- WeCom long connections -----------------------------------------
    async def connection_once(self, stop: asyncio.Event, tasks: set) -> bool:
        platform = self.platforms.get("wecom")
        if platform is None:
            return False
        if len(tasks) >= self.max_wecom:
            return False
        row = await self._db("claim_connection", lease_seconds=LEASE_SECONDS * 3)
        if not row:
            return False
        task = asyncio.create_task(self._hold(platform, row, stop))
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        return True

    async def _hold(self, platform, row, stop) -> None:
        state = {"status": row["status"]}

        async def deliver(event: Inbound) -> None:
            from src.platform.chat_apps.webhook_router import store

            event = Inbound(**{**event.__dict__, "account_id": row["external_id"]})
            await run_blocking(store, self.repository, [event])

        async def heartbeat() -> bool:
            try:
                if state["status"] == "pending":
                    await self._db(
                        "mark_connection", id=row["id"], fence=row["fence"], status="active"
                    )
                    state["status"] = "active"
                await self._db(
                    "heartbeat", id=row["id"], fence=row["fence"], lease_seconds=LEASE_SECONDS * 3
                )
                return True
            except StaleFence:
                return False

        try:
            result = await platform.hold(
                row["external_id"], credentials.unseal(row["secret"]), deliver, heartbeat, stop
            )
        except Exception:
            logger.exception("chat_app_wecom_connection_failed")
            result = "stopped"
        self.stats["wecom_" + result] += 1
        with suppress(StaleFence):
            if result in ("failed", "displaced"):
                await self._db("mark_connection", id=row["id"], fence=row["fence"], status=result)
            else:
                await self._db("release", kind="connection", id=row["id"], fence=row["fence"])

    # --- process --------------------------------------------------------
    async def serve(self, stop: asyncio.Event) -> None:
        holds: set[asyncio.Task] = set()

        async def loop(step, idle):
            while not stop.is_set():
                try:
                    busy = await step()
                except Exception:
                    logger.exception("chat_app_loop_failed")
                    busy = False
                if not busy:
                    with suppress(TimeoutError):
                        await asyncio.wait_for(stop.wait(), idle)

        async def stats():
            last_scrub = 0.0
            while not stop.is_set():
                with suppress(TimeoutError):
                    await asyncio.wait_for(stop.wait(), STATS_INTERVAL_SECONDS)
                logger.info(
                    "chat_gateway_stats",
                    extra={
                        "chat_gateway": {
                            **dict(self.stats),
                            "wecom_held": len(holds),
                            "worker": self.worker,
                        }
                    },
                )
                self.stats.clear()
                if time.monotonic() - last_scrub > SCRUB_INTERVAL_SECONDS:
                    last_scrub = time.monotonic()
                    with suppress(Exception):
                        await self._db("scrub")

        loops = [
            asyncio.create_task(loop(self.inbox_once, IDLE_SECONDS)),
            asyncio.create_task(loop(self.reply_once, IDLE_SECONDS)),
            asyncio.create_task(loop(lambda: self.connection_once(stop, holds), 10.0)),
            asyncio.create_task(stats()),
        ]
        await stop.wait()
        await asyncio.gather(*loops, return_exceptions=True)
        await asyncio.gather(*holds, return_exceptions=True)
        logger.info("chat_gateway_stopped", extra={"chat_gateway": {"worker": self.worker}})


def preflight(repository: ChatAppRepository) -> None:
    """Exit before claiming if the database lacks the command functions."""
    repository.gateway("scrub", "preflight")


def workbench_waker():
    """The owner's Personal Agent VM for this project: lazily ensure and wake it
    (and its Project Host VM) while the question is admitted."""
    from src.platform.access.composition import build_workbench_service

    service = None

    async def wake(user, project):
        nonlocal service
        service = service or build_workbench_service()
        await service.open_personal_agent(user, project)

    return wake


async def main() -> None:
    from src.config import settings
    from src.platform.agent.host_runner import get_host_agent_runner
    from src.platform.chat_apps.dependencies import get_platforms, mentions
    from src.platform.entitlements.service import EntitlementService
    from src.platform.project.write_lease import install_storage_write_admission
    from src.platform.repository_policy import load_repository_policy

    install_storage_write_admission()
    load_repository_policy()
    repository = ChatAppRepository()
    await run_blocking(preflight, repository)
    platforms = get_platforms()
    gateway = Gateway(
        repository,
        get_host_agent_runner(),
        platforms,
        EntitlementService(),
        web_origin=settings.FRONTEND_URL,
        mentions=mentions(),
        max_wecom=settings.CHAT_APPS_WECOM_MAX_CONNECTIONS,
        prewake=workbench_waker(),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for value in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(value, stop.set)
    if not platforms:
        logger.info("chat_gateway_idle", extra={"chat_gateway": {"reason": "no platforms"}})
        await stop.wait()
        return
    callbacks = asyncio.create_task(keep_callbacks(settings, platforms, stop))
    try:
        await gateway.serve(stop)
    finally:
        callbacks.cancel()


async def keep_callbacks(settings, platforms, stop, attempts=5) -> None:
    """Point Telegram at PUBLIC_URL; retry while the API of this release comes up."""
    from src.platform.chat_apps.callbacks import sync_callbacks

    for _ in range(attempts):
        results = await sync_callbacks(settings, platforms)
        if "failed" not in results.values():
            return
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), 60)
        if stop.is_set():
            return


if __name__ == "__main__":
    from src.utils.logging_setup import setup_logging

    setup_logging()
    asyncio.run(main())
