"""What managers do in Desktop: add a chat, let it in, change it, take over, remove.

Slack channels are picked in Desktop: the API reads the workspace's channels
with its bot token and joins the one picked, so nobody copies ``/invite``.
"""

from __future__ import annotations

import asyncio
import logging

from fastapi import HTTPException

from src.infra.execution.runner import run_blocking
from src.platform.chat_apps import codes, credentials
from src.platform.chat_apps.ports import PlatformError, RateLimited
from src.platform.chat_apps.repository import ChatAppRepository
from src.platform.chat_apps.schemas import (
    BindChannel,
    ChangeChat,
    ConnectBot,
    SetSessionSync,
    StartLink,
)

logger = logging.getLogger(__name__)


class ChatAppService:
    def __init__(self, repository: ChatAppRepository, platforms: dict, agents=None, mentions=None):
        self.repository = repository
        self.platforms = platforms
        self.agents = agents
        self.mentions = mentions or {}

    def _platform(self, name: str):
        platform = self.platforms.get(name)
        if platform is None:
            raise HTTPException(404, detail={"code": "chat_app_platform_off"})
        return platform

    def list(self, user: str, project: str):
        value = self.repository.human("list", user, project_id=project)
        value["platforms"] = sorted(self.platforms)
        # How people call it in each app (Telegram: the bot's username).
        value["mentions"] = {p: self.mentions.get(p, "@PuppyOne") for p in value["platforms"]}
        # What a workspace must have granted for everything to work (Slack): a
        # connection missing any of them is offered "Reconnect".
        value["required_scopes"] = {
            name: sorted(platform.required_scopes)
            for name, platform in sorted(self.platforms.items())
            if getattr(platform, "required_scopes", None)
        }
        return value

    def list_sessions(self, user: str, project: str, session_id: str | None = None):
        return self.repository.human("list_sessions", user, project_id=project, session_id=session_id)

    def is_slack_session(self, user: str, project: str, session_id: str) -> bool:
        result = self.repository.human(
            "is_slack_session", user, project_id=project, session_id=session_id
        )
        return result["slack"]

    def set_sync(self, user: str, project: str, session_id: str, body: SetSessionSync):
        return self.repository.human(
            "set_sync", user, project_id=project, session_id=session_id, synced=body.synced
        )

    def start(self, user: str, project: str, body: StartLink):
        platform = self._platform(body.platform)
        connection = str(body.connection_id) if body.connection_id else None
        if body.platform == "telegram":
            raw = codes.link_code()
            link = self._start(user, project, "telegram", "knock", raw)
            return {"link": link, "links": platform.start_links(raw)}
        if body.platform == "wecom":
            if connection is None:
                raise HTTPException(422, detail={"code": "chat_app_invalid_request"})
            raw = codes.short_code()
            link = self._start(user, project, "wecom", "knock", raw, connection)
            return {"link": link, "code": raw}
        if connection is not None:
            link = self._start(user, project, "slack", "slack_wait", codes.link_code(), connection)
            return {"link": link, "invite": "/invite @PuppyOne"}
        raw = codes.link_code()
        link = self._start(user, project, "slack", "slack_install", raw)
        return {"link": link, "install_url": platform.authorize_url(raw)}

    def _start(self, user, project, platform, purpose, raw, connection=None):
        return self.repository.human(
            "start_link",
            user,
            project_id=project,
            platform=platform,
            purpose=purpose,
            code_hash=codes.code_hash(raw),
            connection_id=connection,
        )

    def link_status(self, user: str, project: str, link_id: str):
        return self.repository.human("link_status", user, project_id=project, link_id=link_id)

    def connect(self, user: str, project: str, body: ConnectBot):
        self._platform("wecom")
        return self.repository.human(
            "connect",
            user,
            project_id=project,
            platform="wecom",
            external_id=body.bot_id.strip(),
            display_name=(body.display_name or "").strip() or None,
            secret=credentials.seal(body.secret.strip()),
        )

    def decide(self, user: str, project: str, chat: str, decision: str, locale: str | None = None):
        values = {"locale": locale} if locale else {}
        return self.repository.human(
            "decide", user, project_id=project, conversation_id=chat, decision=decision, **values
        )

    # -- Slack: pick a channel ------------------------------------------------

    async def _workspace(self, user: str, project: str, connection: str) -> dict:
        return await run_blocking(
            self.repository.human,
            "slack_connection",
            user,
            project_id=project,
            connection_id=connection,
        )

    async def channels(self, user: str, project: str, connection: str, query: str = ""):
        """The workspace's channels to pick from, and which are taken already."""
        slack = self._platform("slack")
        workspace = await self._workspace(user, project, connection)
        try:
            found, complete = await slack.list_channels(
                credentials.unseal(workspace["secret"]), workspace["external_id"]
            )
        except PlatformError as exc:
            raise _slack_failed(exc) from None
        bound = workspace.get("bound") or {}
        needle = query.strip().lstrip("#").lower()
        rows = sorted(
            (
                channel | {"bound": bound.get(channel["id"])}
                for channel in found
                if channel["id"] and (not needle or needle in channel["name"].lower())
            ),
            key=lambda channel: channel["name"],
        )
        return {
            "connection_id": workspace["id"],
            "workspace_name": workspace["display_name"],
            "channels": rows,
            "complete": complete,
            "missing_scopes": sorted(
                set(getattr(slack, "required_scopes", ()))
                - set(workspace.get("granted_scopes") or ())
            ),
        }

    async def bind(self, user: str, project: str, body: BindChannel):
        """Join the picked channel (public) and let the Agent in there at once."""
        slack = self._platform("slack")
        connection = str(body.connection_id)
        workspace = await self._workspace(user, project, connection)
        taken = (workspace.get("bound") or {}).get(body.channel_id)
        if taken and not taken.get("here"):
            raise HTTPException(409, detail={"code": "chat_app_channel_taken"})
        token, team = credentials.unseal(workspace["secret"]), workspace["external_id"]
        try:
            channel = await slack.channel_info(token, team, body.channel_id)
            if channel["archived"]:
                raise HTTPException(409, detail={"code": "chat_app_channel_archived"})
            if not channel["member"]:
                if channel["private"]:
                    # Slack lets no app into a private channel by itself.
                    raise HTTPException(409, detail={"code": "chat_app_channel_private"})
                await slack.join(token, team, body.channel_id)
            # Who the picker is in Slack: the installer is known; anyone else
            # by their confirmed email. Unknown means nobody can ask as them.
            owner = workspace.get("installer_external_id")
            if not owner and workspace.get("email"):
                owner = await slack.find_user(token, team, workspace["email"])
        except PlatformError as exc:
            raise _slack_failed(exc) from None
        return await run_blocking(
            self.repository.human,
            "bind",
            user,
            project_id=project,
            platform="slack",
            connection_id=connection,
            external_chat_id=body.channel_id,
            display_name=f"#{channel['name']}" if channel["name"] else None,
            owner_external_id=owner,
            who_can_ask=body.who_can_ask,
            locale=body.locale,
        )

    def change(self, user: str, project: str, chat: str, body: ChangeChat):
        values = body.model_dump(exclude_unset=True)
        if "enabled" in values and values["enabled"] is None:
            raise HTTPException(422, detail={"code": "chat_app_invalid_request"})
        return self.repository.human(
            "update", user, project_id=project, conversation_id=chat, **values
        )

    def take_over(self, user: str, project: str, chat: str):
        return self.repository.human("take_over", user, project_id=project, conversation_id=chat)

    async def remove(self, user: str, project: str, chat: str):
        value = await run_blocking(
            self.repository.human, "remove", user, project_id=project, conversation_id=chat
        )
        # Running Runs belong to the owner; only the submitter may stop them.
        command_async = getattr(self.agents, "command_async", None)
        for run in value.pop("stop_runs", []) or []:
            try:
                if callable(command_async) and asyncio.iscoroutinefunction(command_async):
                    await command_async(value["owner_user_id"], run, "stop")
                else:
                    await run_blocking(self.agents.command, value["owner_user_id"], run, "stop")
            except HTTPException:
                logger.info("chat_app_remove_stop_skipped", extra={"chat_app": {"run": run}})
        return value


def _slack_failed(exc: PlatformError) -> HTTPException:
    """What Desktop can act on: reconnect for a missing scope, wait when limited."""
    if isinstance(exc, RateLimited):
        return HTTPException(429, detail={"code": "chat_app_rate_limited"})
    text = str(exc)
    if "missing_scope" in text or "not_allowed_token_type" in text:
        return HTTPException(409, detail={"code": "chat_app_reconnect_needed"})
    if "channel_not_found" in text:
        return HTTPException(404, detail={"code": "chat_app_channel_not_found"})
    if "invalid_auth" in text or "token_revoked" in text or "account_inactive" in text:
        return HTTPException(409, detail={"code": "chat_app_connection_not_ready"})
    logger.warning("chat_app_slack_call_failed", extra={"chat_app": {"error": text[:200]}})
    return HTTPException(502, detail={"code": "chat_app_unavailable"})
