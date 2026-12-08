"""Slack: Events API and interactivity in, Web API calls out.

Progress is a stream (``chat.startStream`` / ``appendStream`` / ``stopStream``)
in the question's thread: Slack's own step list (``task_display_mode=plan``),
one line per tool call, with the answer below it in the same message. A
workspace whose Slack refuses the list streams the answer alone, as before. A
stream message cannot carry buttons, so the Stop button lives in a small
companion message that is deleted when the stream ends; while a step waits for
the owner, that message also says what and carries Approve / Deny.
``Sent.ref`` keeps what was already streamed so only the new suffix and the
steps that changed are appended.

Desktop also reads the workspace here: its channels (to pick one), joins a
public one, and finds a person's account by email.
"""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import logging
import re
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

import httpx

from ...words import word
from ...ports import (
    AttachmentRef,
    DownloadedMedia,
    Inbound,
    Message,
    MessageGone,
    NotVerified,
    Pacing,
    PlatformError,
    RateLimited,
    Sent,
    Step,
    Target,
)
from .._common import Clock, TokenBucket, header, safe_equal

log = logging.getLogger(__name__)

SCOPES = (
    "app_mentions:read,chat:write,im:history,channels:read,groups:read,files:read,files:write,"
    # Pick a channel in PuppyOne and join it; continue a thread without a mention;
    # match people to PuppyOne accounts by email ("project members can ask").
    "channels:join,channels:history,groups:history,users:read,users:read.email"
)
#: A workspace installed before these were asked for shows "Reconnect Slack".
REQUIRED_SCOPES = frozenset(SCOPES.split(","))
_MAX_CHANNEL_PAGES = 5
_USER_NAME_TTL = 3600.0
_USER_NAME_CACHE_MAX = 4096
_STREAM_SECONDS = 9 * 60
_STREAM_CHARS = 11_000
_MAX_TEXT = 12_000
_MAX_SKEW = 5 * 60
_IGNORED_SUBTYPES = {"bot_message", "message_changed", "message_deleted"}
#: Slack keeps 50 tasks in one stream.
_MAX_TASKS = 50
_TITLE_MAX = 150
#: Slack refused the step list itself, not the message: this workspace streams
#: the answer alone from now on.
_PLAN_REFUSED = frozenset(
    {
        "invalid_chunks",
        "invalid_arguments",
        "invalid_arg_name",
        "unknown_method",
        "method_deprecated",
        "streaming_mode_mismatch",
        "markdown_text_or_chunks_required",
        "cannot_provide_both_markdown_text_and_chunks",
    }
)


class SlackError(PlatformError):
    """Slack answered ``ok: false``; ``error`` is its code."""

    def __init__(self, method: str, error: str):
        super().__init__(f"slack {method} failed: {error}")
        self.error = error


class _NoList(Exception):
    """Slack refused the step list and there is no answer to stream yet:
    the status line stays a plain message, as before."""


class SlackPlatform:
    name = "slack"
    required_scopes = REQUIRED_SCOPES

    def __init__(
        self,
        client_id: str,
        client_secret: str,
        signing_secret: str,
        public_api_url: str,
        api_base: str = "https://slack.com/api",
        authorize_base: str = "https://slack.com/oauth/v2/authorize",
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Clock = time.time,
        timeout: float = 15.0,
        download_url_allowed: Callable[[str], bool] | None = None,
    ):
        self._client_id = client_id
        self._client_secret = client_secret
        self._signing = signing_secret
        self._redirect = f"{public_api_url.rstrip('/')}/api/v1/chat-apps/slack/oauth/callback"
        self._base = api_base.rstrip("/")
        self._authorize = authorize_base
        self._transport = transport
        self._clock = clock
        self._timeout = timeout
        self._download_url_allowed = download_url_allowed or self._allowed_download_url
        self._client: httpx.AsyncClient | None = None
        self._buckets: dict[tuple[str, str], TokenBucket] = {}
        #: Workspaces whose Slack refused the step list.
        self._plain: set[str] = set()
        #: Cached Slack display names keyed by (team_id, user_id) -> (name, fetched_at).
        self._user_names: dict[tuple[str, str], tuple[str | None, float]] = {}

    # -- ChatPlatform ------------------------------------------------------

    def pacing(self, target: Target) -> Pacing:
        return Pacing(
            min_edit_seconds=1.0,
            max_text=_MAX_TEXT,
            stream_seconds=_STREAM_SECONDS,
            stream_chars=_STREAM_CHARS,
            steps=True,
        )

    def verify(self, headers: dict[str, str], raw_body: bytes) -> None:
        stamp = header(headers, "X-Slack-Request-Timestamp")
        signature = header(headers, "X-Slack-Signature")
        try:
            sent_at = int(stamp)
        except ValueError:
            raise NotVerified("slack timestamp missing") from None
        if abs(self._clock() - sent_at) > _MAX_SKEW:
            raise NotVerified("slack timestamp is stale")
        base = b"v0:" + stamp.encode() + b":" + raw_body
        expected = "v0=" + hmac.new(self._signing.encode(), base, hashlib.sha256).hexdigest()
        if not self._signing or not safe_equal(signature, expected):
            raise NotVerified("slack signature mismatch")

    def handshake(self, headers: dict[str, str], raw_body: bytes) -> dict | None:
        payload = _json(raw_body)
        if payload.get("type") == "url_verification" and "challenge" in payload:
            return {"challenge": payload["challenge"]}
        return None

    def parse(self, headers: dict[str, str], raw_body: bytes) -> list[Inbound]:
        if raw_body.startswith(b"payload="):
            return self._from_interactivity(raw_body)
        payload = _json(raw_body)
        if payload.get("type") != "event_callback":
            return []
        event = payload.get("event")
        if not isinstance(event, dict):
            return []
        kind = event.get("type")
        if kind in {"app_uninstalled", "tokens_revoked"}:
            return self._uninstalled(payload)
        if event.get("bot_id"):
            return []
        if kind == "app_mention":
            found = self._mention(payload, event)
        elif kind == "message":
            found = self._direct_message(payload, event) or self._thread_reply(payload, event)
        elif kind == "member_joined_channel":
            found = self._joined(payload, event)
        elif kind in {"member_left_channel", "channel_left", "group_left"}:
            found = self._left(payload, event)
        else:
            found = None
        return [found] if found else []

    async def send(self, target: Target, message: Message) -> Sent:
        # Status lines are a plain message with Stop, updated in place; the
        # answer streams, and so do the steps once there are any to list.
        if (
            message.stop_reply_id
            and not message.final
            and (not message.status or self._listing(target, message))
        ):
            with contextlib.suppress(_NoList):
                return await self._start_stream(target, message)
        text = self._mentioned(message, target)
        body = self._post_body(target, text, message)
        data = await self._call("chat.postMessage", target, body)
        return Sent(data.get("ts"), {"mode": "message"})

    async def edit(self, target: Target, sent: Sent, message: Message) -> Sent:
        live = bool(message.stop_reply_id) and not message.final
        begins = not message.status or self._listing(target, message)
        if sent.ref.get("mode") != "stream" and live and begins:
            # The answer or the first step begins: the status message keeps
            # only Stop, the rest streams.
            self._take(target, "update", 50)
            await self._call(
                "chat.update",
                target,
                {
                    **self._post_body(
                        target, "", Message("", stop_reply_id=message.stop_reply_id), update=True
                    ),
                    "ts": sent.message_id,
                },
            )
            try:
                ref = await self._open_stream(
                    target, _answer(message), {"mode": "stream", "offset": 0}, message
                )
            except _NoList:
                ref = None  # the status line goes back into its message below
            if ref is not None:
                ref["stop_ts"] = sent.message_id
                await self._companion(target, ref, message)
                return Sent(ref["ts"], ref)
        if sent.ref.get("mode") != "stream":
            self._take(target, "update", 50)
            body = self._post_body(target, self._mentioned(message, target), message, update=True)
            body["ts"] = sent.message_id
            await self._call("chat.update", target, body)
            return sent
        return await self._edit_stream(target, sent, message)

    async def notify(self, target: Target, text: str) -> None:
        body: dict[str, Any] = {"channel": target.external_chat_id, "text": text}
        thread = self._thread_ts(target)
        if thread:
            body["thread_ts"] = thread
        if target.asker_external_id:
            body["user"] = target.asker_external_id
            await self._call("chat.postEphemeral", target, body)
        else:
            await self._call("chat.postMessage", target, body)

    async def leave(self, target: Target) -> None:
        return None  # leaving needs a scope we do not request

    # -- MediaPlatform -----------------------------------------------------

    @staticmethod
    def _allowed_download_url(url: str) -> bool:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        return parsed.scheme == "https" and (
            host == "files.slack.com" or host.endswith(".slack.com")
        )

    async def download_file(
        self, target: Target, attachment: AttachmentRef, *, max_bytes: int
    ) -> DownloadedMedia:
        if not target.credential:
            raise PlatformError("slack download without a bot token")
        url = (attachment.url or "").strip()
        if not url or not self._download_url_allowed(url):
            raise PlatformError("slack download url rejected")
        try:
            response = await self._http().get(
                url,
                headers={"Authorization": f"Bearer {target.credential}"},
                follow_redirects=True,
            )
        except httpx.HTTPError as exc:
            raise PlatformError(f"slack file download: {type(exc).__name__}") from None
        if response.status_code == 429:
            raise RateLimited(_retry_after(response))
        if response.status_code != 200:
            raise PlatformError(f"slack file download failed: {response.status_code}")
        content_type = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        # Slack redirects unauthorized file downloads (missing files:read scope) to an HTML login page.
        if content_type == "text/html":
            raise PlatformError("slack file download failed: missing_scope")
        data = response.content
        if not data or len(data) > max_bytes:
            raise PlatformError("slack file download empty or exceeds limit")
        mime = content_type if content_type.startswith("image/") else attachment.mime_type
        return DownloadedMedia(name=attachment.name, mime_type=mime, data=data)

    async def upload_image(
        self,
        target: Target,
        *,
        filename: str,
        mime_type: str,
        data: bytes,
        comment: str | None = None,
    ) -> str | None:
        """Upload an image to a Slack channel/thread using the v2 external upload API."""
        if not data:
            return None
        # Step 1: request an external upload URL (form-encoded per Slack docs).
        ticket = await self._call(
            "files.getUploadURLExternal",
            target,
            {"filename": filename, "length": str(len(data))},
            form=True,
        )
        upload_url = ticket.get("upload_url")
        file_id = ticket.get("file_id")
        if not upload_url or not file_id:
            raise PlatformError("slack getUploadURLExternal missing upload_url or file_id")
        # Step 2: POST raw bytes to the signed upload_url (no Slack Authorization header).
        try:
            put = await self._http().post(
                str(upload_url),
                content=data,
                headers={"Content-Type": mime_type},
            )
        except httpx.HTTPError as exc:
            raise PlatformError(f"slack upload binary: {type(exc).__name__}") from None
        if not (200 <= put.status_code < 300):
            raise PlatformError(f"slack upload binary failed: {put.status_code}")
        # Step 3: complete upload and share into the target channel / thread.
        complete_body: dict[str, Any] = {
            "files": [{"id": str(file_id), "title": filename}],
            "channel_id": target.external_chat_id,
            "thread_ts": self._thread_ts(target),
            "initial_comment": comment,
        }
        await self._call("files.completeUploadExternal", target, complete_body)
        return str(file_id)

    # -- InstallPlatform ---------------------------------------------------

    def authorize_url(self, state: str) -> str:
        query = urlencode(
            {
                "client_id": self._client_id,
                "scope": SCOPES,
                "redirect_uri": self._redirect,
                "state": state,
            }
        )
        return f"{self._authorize}?{query}"

    async def exchange(self, code: str) -> dict[str, Any]:
        client = self._http()
        try:
            response = await client.post(
                f"{self._base}/oauth.v2.access",
                data={
                    "code": code,
                    "client_id": self._client_id,
                    "client_secret": self._client_secret,
                    "redirect_uri": self._redirect,
                },
            )
            data = response.json()
        except (httpx.HTTPError, ValueError):
            raise PlatformError("slack oauth.v2.access failed") from None
        if not isinstance(data, dict) or not data.get("ok"):
            error = data.get("error", "unknown") if isinstance(data, dict) else "unknown"
            raise PlatformError(f"slack oauth failed: {error}")
        team = data.get("team") or {}
        raw_scope = str(data.get("scope") or "")
        scopes = list(dict.fromkeys(part.strip() for part in raw_scope.split(",") if part.strip()))
        return {
            "team_id": str(team.get("id", "")),
            "team_name": str(team.get("name", "")),
            "bot_token": str(data.get("access_token", "")),
            "installer_user_id": str((data.get("authed_user") or {}).get("id", "")),
            "bot_user_id": str(data.get("bot_user_id", "")),
            "scopes": scopes,
        }

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    # -- parsing -----------------------------------------------------------

    @staticmethod
    def _bot_user(payload: dict[str, Any]) -> str | None:
        for auth in payload.get("authorizations") or []:
            if auth.get("is_bot") and auth.get("user_id"):
                return str(auth["user_id"])
        return None

    @staticmethod
    def _trust(payload: dict[str, Any], event: dict[str, Any]) -> str:
        profile = event.get("user_profile") or {}
        if (
            event.get("is_restricted")
            or event.get("is_ultra_restricted")
            or profile.get("is_restricted")
            or profile.get("is_ultra_restricted")
        ):
            return "guest"
        team = payload.get("team_id")
        theirs = event.get("user_team") or event.get("source_team")
        if team and theirs and theirs != team:
            return "external"
        return "member"

    def _fields(self, payload: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
        files = event.get("files") or []
        attachments = tuple(
            AttachmentRef(
                id=str(item.get("id") or ""),
                name=str(item.get("name") or item.get("title") or "file"),
                mime_type=str(item.get("mimetype") or "application/octet-stream").lower(),
                size=item.get("size") if isinstance(item.get("size"), int) else None,
                url=item.get("url_private_download") or item.get("url_private"),
            )
            for item in files
            if isinstance(item, dict)
        )
        profile = event.get("user_profile")
        asker_label = _extract_user_name({"profile": profile}) if isinstance(profile, dict) else None
        return {
            "platform": self.name,
            "via": "message",
            "account_id": payload.get("team_id"),
            "external_event_id": payload.get("event_id"),
            "asker_external_id": event.get("user"),
            "asker_label": asker_label,
            "asker_trust": self._trust(payload, event),
            "has_attachments": bool(files),
            "attachments": attachments,
            "message_id": event.get("ts"),
        }

    def _mention(self, payload: dict[str, Any], event: dict[str, Any]) -> Inbound | None:
        if event.get("subtype") in _IGNORED_SUBTYPES:
            return None
        team, channel, ts = payload.get("team_id"), event.get("channel"), event.get("ts")
        if not (team and channel and ts and event.get("user")):
            return None
        bot = self._bot_user(payload)
        text = event.get("text") or ""
        pattern = (
            rf"<@{re.escape(bot)}(?:\|[^>]*)?>" if bot else r"^\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>"
        )
        text = re.sub(pattern, "", text, count=0 if bot else 1).strip()
        return Inbound(
            message_key=f"{team}:{channel}:{ts}",
            kind="question",
            external_chat_id=channel,
            chat_kind="dm" if event.get("channel_type") == "im" else "group",
            external_thread_key=event.get("thread_ts") or ts,
            text=text,
            **self._fields(payload, event),
        )

    def _direct_message(self, payload: dict[str, Any], event: dict[str, Any]) -> Inbound | None:
        if event.get("channel_type") != "im" or event.get("subtype") not in (None, "file_share"):
            return None
        team, channel, ts, user = (
            payload.get("team_id"),
            event.get("channel"),
            event.get("ts"),
            event.get("user"),
        )
        if not (team and channel and ts and user) or user == self._bot_user(payload):
            return None
        return Inbound(
            message_key=f"{team}:{channel}:{ts}",
            kind="question",
            external_chat_id=channel,
            chat_kind="dm",
            external_thread_key="dm",
            text=(event.get("text") or "").strip(),
            **self._fields(payload, event),
        )

    def _thread_reply(self, payload: dict[str, Any], event: dict[str, Any]) -> Inbound | None:
        """A reply in a channel thread that does not mention the Agent (a mention
        arrives as ``app_mention``). Kept only where the Agent already works."""
        if event.get("channel_type") not in ("channel", "group"):
            return None
        if event.get("subtype") not in (None, "file_share"):
            return None
        team, channel, ts, user = (
            payload.get("team_id"),
            event.get("channel"),
            event.get("ts"),
            event.get("user"),
        )
        thread = event.get("thread_ts")
        bot = self._bot_user(payload)
        if not (team and channel and ts and user and thread) or thread == ts or user == bot:
            return None
        text = event.get("text") or ""
        if bot and f"<@{bot}" in text:
            return None
        return Inbound(
            message_key=f"{team}:{channel}:{ts}",
            kind="question",
            external_chat_id=channel,
            chat_kind="group",
            external_thread_key=thread,
            text=text.strip(),
            unaddressed=True,
            **self._fields(payload, event),
        )

    def _left(self, payload: dict[str, Any], event: dict[str, Any]) -> Inbound | None:
        """Removed from a channel: by someone (``member_left_channel`` naming the
        bot) or when it was archived or kicked (``channel_left`` / ``group_left``)."""
        team, channel, event_id = payload.get("team_id"), event.get("channel"), payload.get("event_id")
        if isinstance(channel, dict):
            channel = channel.get("id")
        if not (team and channel and event_id):
            return None
        if event.get("type") == "member_left_channel" and event.get("user") != self._bot_user(payload):
            return None
        return Inbound(
            platform=self.name,
            message_key=f"{team}:{event_id}",
            via="membership",
            kind="left",
            external_chat_id=channel,
            account_id=team,
            external_event_id=event_id,
        )

    def _joined(self, payload: dict[str, Any], event: dict[str, Any]) -> Inbound | None:
        bot = self._bot_user(payload)
        team, channel = payload.get("team_id"), event.get("channel")
        if not (bot and team and channel and event.get("user") == bot and payload.get("event_id")):
            return None
        return Inbound(
            platform=self.name,
            message_key=f"{team}:{payload['event_id']}",
            via="membership",
            kind="joined",
            external_chat_id=channel,
            account_id=team,
            external_event_id=payload["event_id"],
            asker_external_id=event.get("inviter"),
        )

    def _uninstalled(self, payload: dict[str, Any]) -> list[Inbound]:
        team, event_id = payload.get("team_id"), payload.get("event_id")
        if not (team and event_id):
            return []
        return [
            Inbound(
                platform=self.name,
                message_key=f"uninstall:{event_id}",
                via="membership",
                kind="uninstalled",
                external_chat_id=team,
                account_id=team,
                external_event_id=event_id,
            )
        ]

    def _from_interactivity(self, raw_body: bytes) -> list[Inbound]:
        try:
            values = parse_qs(raw_body.decode("utf-8"), keep_blank_values=True)
            payload = json.loads(values["payload"][0])
        except (KeyError, IndexError, ValueError):
            return []
        if not isinstance(payload, dict) or payload.get("type") != "block_actions":
            return []
        action = next(
            (
                a
                for a in payload.get("actions") or []
                if a.get("action_id") in ("stop", "approve", "deny")
            ),
            None,
        )
        user = payload.get("user") or {}
        channel = (payload.get("channel") or {}).get("id")
        team = (payload.get("team") or {}).get("id")
        trigger = payload.get("trigger_id") or (action or {}).get("action_ts")
        if not (action and channel and team and trigger and user.get("id")):
            return []
        message = payload.get("message") or {}
        pressed = action.get("action_id")
        value = action.get("value")
        if pressed != "stop":
            value = f"{'allow' if pressed == 'approve' else 'deny'}|{value or ''}"
        return [
            Inbound(
                platform=self.name,
                message_key=f"act:{trigger}",
                via="action",
                kind="stop" if pressed == "stop" else "approve",
                external_chat_id=channel,
                chat_kind="dm" if channel.startswith("D") else "group",
                account_id=team,
                external_thread_key=message.get("thread_ts") or None,
                asker_external_id=user["id"],
                asker_label=user.get("username") or user.get("name"),
                message_id=message.get("ts"),
                action_value=value,
                handle={"response_url": payload.get("response_url")},
            )
        ]

    # -- sending -----------------------------------------------------------

    @staticmethod
    def _thread_ts(target: Target) -> str | None:
        key = target.external_thread_key
        return key if key and key != "dm" else target.reply_to

    @staticmethod
    def _mentioned(message: Message, target: Target) -> str:
        text = message.text
        if message.mention and target.asker_external_id and message.mention in text:
            text = text.replace(message.mention, f"<@{target.asker_external_id}>", 1)
        return text

    def _post_body(
        self, target: Target, text: str, message: Message, *, update: bool = False
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"channel": target.external_chat_id, "text": text or " "}
        thread = self._thread_ts(target)
        if thread and not update:
            body["thread_ts"] = thread
        blocks: list[dict[str, Any]] = []
        if text:
            blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": text}})
        buttons: list[dict[str, Any]] = []
        if message.approval and not message.final:
            buttons.extend(_approval_buttons(message.approval, target.locale))
        if message.stop_reply_id and not message.final:
            buttons.append(_stop_button(message.stop_reply_id, target.locale))
        if message.button:
            buttons.append(_link_button(*message.button))
        if buttons:
            blocks.append({"type": "actions", "elements": buttons})
        if message.open_url:
            blocks.append(_open_context(message.open_url, target.locale))
        if len(blocks) > (1 if text else 0):
            body["blocks"] = blocks
        return body

    def _planned(self, target: Target, message: Message) -> bool:
        """Steps go in Slack's own list, unless this workspace refused one."""
        return message.steps_title is not None and _team(target) not in self._plain

    def _listing(self, target: Target, message: Message) -> bool:
        return bool(message.steps) and self._planned(target, message)

    async def _start_stream(self, target: Target, message: Message) -> Sent:
        ref = await self._open_stream(
            target, _answer(message), {"mode": "stream", "offset": 0}, message
        )
        stop_ts = None
        if message.stop_reply_id:
            # While a step waits for the owner, the Stop message also asks.
            asking = message.text if message.approval else ""
            body = self._post_body(
                target,
                asking,
                Message(asking, stop_reply_id=message.stop_reply_id, approval=message.approval),
            )
            if not asking:
                body["text"] = word("stop", target.locale)
            companion = await self._call("chat.postMessage", target, body)
            stop_ts = companion.get("ts")
            if message.approval:
                ref["approval"] = message.approval[1]
        ref["stop_ts"] = stop_ts
        return Sent(ref["ts"], ref)

    async def _open_stream(
        self, target: Target, text: str, ref: dict[str, Any], message: Message | None = None
    ) -> dict[str, Any]:
        self._take(target, "start", 20)
        body: dict[str, Any] = {"channel": target.external_chat_id}
        thread = self._thread_ts(target)
        if thread:
            body["thread_ts"] = thread
        if target.account_id:
            body["recipient_team_id"] = target.account_id
        if target.asker_external_id:
            body["recipient_user_id"] = target.asker_external_id
        listed = message is not None and self._planned(target, message)
        ref = {key: value for key, value in ref.items() if key not in ("tasks", "title", "said")}
        data = None
        chunks = self._plan_chunks(target, message, ref) + _words(text) if message else []
        if listed and not chunks:
            listed = False  # nothing to list or say yet: a plain stream, as before
        if listed:
            try:
                data = await self._call(
                    "chat.startStream",
                    target,
                    {**body, "task_display_mode": "plan", "chunks": chunks},
                )
            except SlackError as exc:
                if exc.error not in _PLAN_REFUSED:
                    raise
                # Slack will not list steps here: stream the answer alone, as before.
                log.warning("chat_app_slack_plan_refused", extra={"chat_app": {"error": exc.error}})
                self._plain.add(_team(target))
                if not text:
                    raise _NoList from None
                listed = False
        if data is None:
            if text:
                body["markdown_text"] = text
            data = await self._call("chat.startStream", target, body)
        opened = {
            **ref,
            "ts": data.get("ts"),
            "streamed": len(text),
            "started_at": self._clock(),
            "plan": listed,
        }
        if listed and message is not None:
            self._mark(target, message, opened)
        if not ref.get("offset"):
            opened["sha"] = _sha(text)
        return opened

    def _plan_chunks(
        self, target: Target, message: Message, ref: dict[str, Any]
    ) -> list[dict[str, Any]]:
        """The step list's changes since this stream last showed it; nothing
        until there is a step, so a plain answer has no empty list above it."""
        if ref.get("tasks_off") or message.steps_title is None or not message.steps:
            return []
        shown = ref.get("tasks") or {}
        said = ref.get("said") or {}
        chunks: list[dict[str, Any]] = []
        if message.steps_title != ref.get("title"):
            chunks.append({"type": "plan_update", "title": message.steps_title[:_TITLE_MAX]})
        for step in _tasks(message.steps, target.locale):
            if shown.get(step.id) == _seen(step):
                continue
            chunk: dict[str, Any] = {
                "type": "task_update",
                "id": step.id,
                "title": step.title[:_TITLE_MAX],
                "status": step.status,
            }
            # Slack adds a step's details to what it already shows (a status
            # change resent them as "/repo/repo"): say each line once, a new
            # one under the last.
            if step.details and said.get(step.id) != _said(step.details):
                chunk["details"] = ("\n" if step.id in said else "") + step.details
            chunks.append(chunk)
        return chunks

    @staticmethod
    def _mark(target: Target, message: Message, ref: dict[str, Any]) -> None:
        """Remember the step list this stream now shows."""
        if not message.steps:
            return
        listed = _tasks(message.steps, target.locale)
        ref["title"] = message.steps_title
        ref["tasks"] = {step.id: _seen(step) for step in listed}
        ref["said"] = {
            **(ref.get("said") or {}),
            **{step.id: _said(step.details) for step in listed if step.details},
        }

    async def _append(
        self, target: Target, ref: dict[str, Any], message: Message, text: str
    ) -> None:
        """Add text to the open stream and, in a step list, the steps that changed."""
        body: dict[str, Any] = {"channel": target.external_chat_id, "ts": ref["ts"]}
        if not ref.get("plan"):
            if text:
                await self._call("chat.appendStream", target, {**body, "markdown_text": text})
            return
        steps = self._plan_chunks(target, message, ref)
        if not steps and not text:
            return
        try:
            await self._call("chat.appendStream", target, {**body, "chunks": steps + _words(text)})
        except SlackError as exc:
            if exc.error != "invalid_chunks" or not steps:
                raise
            # Slack refused a step: keep answering, without the list.
            log.warning("chat_app_slack_steps_refused", extra={"chat_app": {"error": exc.error}})
            ref["tasks_off"] = True
            if text:
                await self._call("chat.appendStream", target, {**body, "chunks": _words(text)})
            return
        if steps:
            self._mark(target, message, ref)

    async def _list_steps(
        self, target: Target, ref: dict[str, Any], message: Message
    ) -> dict[str, Any]:
        """A status line where Slack lists steps: only the steps that changed."""
        done = int(ref.get("offset", 0)) + int(ref.get("streamed", 0))
        if ref.get("ts") is not None and self._expired(ref):
            await self._stop_stream(target, ref, None)
            ref = {**ref, "offset": done, "streamed": 0, "ts": None}
        if ref.get("ts") is None:
            if not self._listing(target, message) or ref.get("tasks_off"):
                return ref
            # The last stream ran out of time: the list goes on in a new one.
            try:
                return await self._open_stream(target, "", {**ref, "offset": done}, message)
            except _NoList:
                return ref
        await self._append(target, ref, message, "")
        return ref

    def _expired(self, ref: dict[str, Any]) -> bool:
        return self._clock() - float(ref["started_at"]) >= _STREAM_SECONDS

    async def _companion(self, target: Target, ref: dict[str, Any], message: Message) -> None:
        """While the answer streams, the Stop message also asks the owner to
        approve a step, and goes back to just Stop once that is decided."""
        shown = ref.get("approval")
        wanted = message.approval[1] if message.approval else None
        if shown == wanted or not ref.get("stop_ts") or not message.stop_reply_id:
            return
        text = message.text if wanted else ""
        body = self._post_body(
            target,
            text,
            Message(text, stop_reply_id=message.stop_reply_id, approval=message.approval),
            update=True,
        )
        if not text:
            body["text"] = word("stop", target.locale)
        self._take(target, "update", 50)
        with contextlib.suppress(MessageGone):
            await self._call("chat.update", target, {**body, "ts": ref["stop_ts"]})
        if wanted:
            ref["approval"] = wanted
        else:
            ref.pop("approval", None)

    async def _edit_stream(self, target: Target, sent: Sent, message: Message) -> Sent:
        ref = dict(sent.ref)
        if not message.final:
            await self._companion(target, ref, message)
        if message.status and not message.final:
            # A stream only grows; the status line has nowhere to go, but the
            # steps it names do where Slack lists them.
            if ref.get("plan"):
                ref = await self._list_steps(target, ref, message)
            return Sent(ref.get("ts") or sent.message_id, ref)
        full = message.text
        channel = target.external_chat_id
        done = int(ref.get("offset", 0)) + int(ref.get("streamed", 0))
        if ref.get("sha") and _sha(full[:done]) != ref["sha"]:
            # The text changed behind what was streamed: close it, say it again in full.
            if ref.get("ts") is not None:
                await self._stop_stream(target, ref, None)
            ref = {**ref, "offset": 0, "streamed": 0, "ts": None}
            done = 0
        pending = full[done:]
        while True:
            if ref.get("ts") is None:
                if not pending:
                    break
                first = pending[:_STREAM_CHARS]
                ref = await self._open_stream(target, first, {**ref, "offset": done}, message)
                pending = pending[len(first) :]
                done += len(first)
                continue
            room = _STREAM_CHARS - int(ref["streamed"])
            expired = self._expired(ref)
            chunk = pending[: max(room, 0)]
            await self._append(target, ref, message, chunk)
            if chunk:
                ref["streamed"] = int(ref["streamed"]) + len(chunk)
                pending = pending[len(chunk) :]
                done += len(chunk)
            if pending or expired:
                await self._stop_stream(target, ref, None)
                ref = {**ref, "offset": done, "streamed": 0, "ts": None}
                continue
            break
        if message.final:
            if ref.get("ts") is not None:
                await self._stop_stream(target, ref, message.open_url)
            elif message.open_url:
                await self._call(
                    "chat.postMessage",
                    target,
                    {
                        "channel": channel,
                        "text": word("open", target.locale),
                        "thread_ts": self._thread_ts(target),
                        "blocks": [_open_context(message.open_url, target.locale)],
                    },
                )
            await self._drop_companion(target, ref)
            ref = {**ref, "ts": None, "stop_ts": None, "closed": True}
        ref["sha"] = _sha(full[:done])
        return Sent(ref.get("ts") or sent.message_id, ref)

    async def _stop_stream(self, target: Target, ref: dict[str, Any], open_url: str | None) -> None:
        body: dict[str, Any] = {"channel": target.external_chat_id, "ts": ref["ts"]}
        if open_url:
            body["blocks"] = [_open_context(open_url, target.locale)]
        # MessageGone: Slack's own timeout already closed it; what was streamed is kept.
        with contextlib.suppress(MessageGone):
            await self._call("chat.stopStream", target, body)

    async def _drop_companion(self, target: Target, ref: dict[str, Any]) -> None:
        if not ref.get("stop_ts"):
            return
        # A lingering Stop button is harmless; dispatch answers "already finished".
        with contextlib.suppress(PlatformError):
            await self._call(
                "chat.delete", target, {"channel": target.external_chat_id, "ts": ref["stop_ts"]}
            )

    def _take(self, target: Target, kind: str, per_minute: int) -> None:
        key = (target.account_id or "-", kind)
        bucket = self._buckets.setdefault(key, TokenBucket(per_minute, 60.0, self._clock))
        wait = bucket.take()
        if wait > 0:
            raise RateLimited(wait)

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(transport=self._transport, timeout=self._timeout)
        return self._client

    async def chat_title(self, target: Target) -> str | None:
        """A channel's name, for a chat that knocks: events carry only its id.

        Read methods take form fields, not JSON. ``None`` when it cannot be read.
        """
        if target.chat_kind != "group":
            return None
        try:
            data = await self._call(
                "conversations.info", target, {"channel": target.external_chat_id}, form=True
            )
        except PlatformError:
            return None
        name = (data.get("channel") or {}).get("name")
        return f"#{name}" if name else None

    # -- the workspace, for Desktop and for "members" -----------------------

    def _cache_user_name(self, team: str, user: str, name: str | None) -> None:
        now = self._clock()
        if len(self._user_names) >= _USER_NAME_CACHE_MAX:
            self._user_names = {
                key: entry
                for key, entry in self._user_names.items()
                if now - entry[1] < _USER_NAME_TTL
            }
            if len(self._user_names) >= _USER_NAME_CACHE_MAX:
                self._user_names.clear()
        self._user_names[(team, user)] = (name, now)

    async def user_name(self, target: Target, user: str) -> str | None:
        """A person's display name (``users:read``), cached per workspace + user
        for ~1 hour. Never raises so a failed lookup cannot drop the message."""
        if not user:
            return None
        team = _team(target)
        key = (team, user)
        now = self._clock()
        cached = self._user_names.get(key)
        if cached is not None and now - cached[1] < _USER_NAME_TTL:
            return cached[0]
        try:
            data = await self._call("users.info", target, {"user": user}, form=True)
        except PlatformError as exc:
            log.info(
                "chat_app_slack_user_name_failed",
                extra={"chat_app": {"error": str(exc)[:200]}},
            )
            return None
        name = _extract_user_name(data.get("user") or {})
        self._cache_user_name(team, user, name)
        return name

    async def user_email(self, target: Target, user: str) -> str | None:
        """A person's confirmed email (``users:read.email``); None for bots,
        deactivated accounts and people without one."""
        data = await self._call("users.info", target, {"user": user}, form=True)
        person = data.get("user") or {}
        if person:
            self._cache_user_name(_team(target), user, _extract_user_name(person))
        if person.get("is_bot") or person.get("deleted"):
            return None
        email = (person.get("profile") or {}).get("email")
        return str(email).strip().lower() if email else None

    async def find_user(self, credential: str, team: str, email: str) -> str | None:
        """The Slack account with this email, or None."""
        try:
            data = await self._call(
                "users.lookupByEmail", _workspace(credential, team), {"email": email}, form=True
            )
        except PlatformError as exc:
            if "users_not_found" in str(exc):
                return None
            raise
        return (data.get("user") or {}).get("id")

    async def list_channels(self, credential: str, team: str) -> tuple[list[dict[str, Any]], bool]:
        """Public channels and the private ones it is already in, not archived.
        Returns (channels, complete); a very large workspace is cut at 1,000."""
        found: list[dict[str, Any]] = []
        cursor = None
        for _ in range(_MAX_CHANNEL_PAGES):
            data = await self._call(
                "conversations.list",
                _workspace(credential, team),
                {
                    "types": "public_channel,private_channel",
                    "exclude_archived": "true",
                    "limit": "200",
                    "cursor": cursor,
                },
                form=True,
            )
            found.extend(_channel(item) for item in data.get("channels") or [])
            cursor = (data.get("response_metadata") or {}).get("next_cursor") or None
            if not cursor:
                return found, True
        return found, False

    async def channel_info(self, credential: str, team: str, channel: str) -> dict[str, Any]:
        data = await self._call(
            "conversations.info", _workspace(credential, team), {"channel": channel}, form=True
        )
        return _channel(data.get("channel") or {}) | {
            "archived": bool((data.get("channel") or {}).get("is_archived"))
        }

    async def join(self, credential: str, team: str, channel: str) -> None:
        """Join a public channel (``channels:join``). A private one needs /invite."""
        await self._call(
            "conversations.join", _workspace(credential, team), {"channel": channel}, form=True
        )

    async def _call(
        self, method: str, target: Target, body: dict[str, Any], *, form: bool = False
    ) -> dict[str, Any]:
        if not target.credential:
            raise PlatformError("slack call without a bot token")
        body = {key: value for key, value in body.items() if value is not None}
        try:
            response = await self._http().post(
                f"{self._base}/{method}",
                **({"data": body} if form else {"json": body}),
                headers={"Authorization": f"Bearer {target.credential}"},
            )
        except httpx.HTTPError as exc:
            raise PlatformError(f"slack {method}: {type(exc).__name__}") from None
        if response.status_code == 429:
            raise RateLimited(_retry_after(response))
        try:
            data = response.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}
        if response.status_code == 200 and data.get("ok"):
            return data
        error = str(data.get("error", response.status_code))
        if error == "ratelimited":
            raise RateLimited(_retry_after(response))
        if error in {"message_not_found", "message_not_in_streaming_state", "cant_update_message"}:
            raise MessageGone(error)
        raise SlackError(method, error)


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _team(target: Target) -> str:
    return target.account_id or "-"


def _extract_user_name(person: dict[str, Any]) -> str | None:
    if not isinstance(person, dict):
        return None
    profile = person.get("profile") or {}
    if not isinstance(profile, dict):
        profile = {}
    for candidate in (
        profile.get("display_name"),
        person.get("real_name"),
        profile.get("real_name"),
        person.get("name"),
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def _answer(message: Message) -> str:
    """What a message adds to the stream: the answer, never a status line."""
    return "" if message.status else message.text


def _words(text: str) -> list[dict[str, Any]]:
    return [{"type": "markdown_text", "text": text}] if text else []


def _tasks(steps: tuple[Step, ...], locale: str) -> list[Step]:
    """At most Slack's 50: the first 49, then one line for the rest."""
    if len(steps) <= _MAX_TASKS:
        return list(steps)
    rest = steps[_MAX_TASKS - 1 :]
    # No details: Slack would pile each newest title under the last.
    more = Step("more", word("step_more", locale, count=len(rest)), rest[-1].status)
    return [*steps[: _MAX_TASKS - 1], more]


def _said(details: str) -> str:
    """A short fingerprint of a step's details line, once Slack shows it."""
    return hashlib.sha256(details.encode()).hexdigest()[:12]


def _seen(step: Step) -> str:
    """A short fingerprint of how a step was last shown."""
    raw = "\x1e".join((step.status, step.title, step.details))
    return hashlib.sha256(raw.encode()).hexdigest()[:12]


def _json(raw: bytes) -> dict[str, Any]:
    try:
        value = json.loads(raw)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def _retry_after(response: httpx.Response) -> float:
    try:
        return float(response.headers.get("retry-after", "1"))
    except ValueError:
        return 1.0


def _workspace(credential: str, team: str) -> Target:
    return Target(platform="slack", external_chat_id="-", account_id=team, credential=credential)


def _channel(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(item.get("id") or ""),
        "name": str(item.get("name") or ""),
        "private": bool(item.get("is_private")),
        "member": bool(item.get("is_member")),
        "members": item.get("num_members") if isinstance(item.get("num_members"), int) else None,
    }


def _stop_button(reply_id: str, locale: str = "en") -> dict[str, Any]:
    return {
        "type": "button",
        "action_id": "stop",
        "value": reply_id,
        "text": {"type": "plain_text", "text": word("stop", locale)},
    }


def _approval_buttons(approval: tuple[str, str], locale: str = "en") -> list[dict[str, Any]]:
    value = f"{approval[0]}|{approval[1]}"[:2000]
    return [
        {
            "type": "button",
            "action_id": "approve",
            "style": "primary",
            "value": value,
            "text": {"type": "plain_text", "text": word("approve", locale)},
        },
        {
            "type": "button",
            "action_id": "deny",
            "value": value,
            "text": {"type": "plain_text", "text": word("deny", locale)},
        },
    ]


def _link_button(label: str, url: str) -> dict[str, Any]:
    return {"type": "button", "text": {"type": "plain_text", "text": label}, "url": url}


def _open_context(url: str, locale: str = "en") -> dict[str, Any]:
    return {
        "type": "context",
        "elements": [{"type": "mrkdwn", "text": f"<{url}|{word('open', locale)}>"}],
    }
