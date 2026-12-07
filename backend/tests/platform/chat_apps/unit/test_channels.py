"""Picking a Slack channel in Desktop: what the API says when Slack refuses."""

import asyncio
import base64
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from src.platform.chat_apps import credentials
from src.platform.chat_apps.ports import PlatformError, RateLimited
from src.platform.chat_apps.schemas import BindChannel
from src.platform.chat_apps.service import ChatAppService, _slack_failed

KEY = base64.b64encode(bytes(range(32))).decode()  # a fixed test key, made here
CONNECTION = "00000000-0000-0000-0000-0000000000c1"


@pytest.fixture
def secrets(monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "CHAT_APPS_ENCRYPTION_KEY", KEY)


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (RateLimited(3), 429, "chat_app_rate_limited"),
        (PlatformError("slack conversations.join failed: missing_scope"), 409, "chat_app_reconnect_needed"),
        (PlatformError("slack conversations.info failed: channel_not_found"), 404, "chat_app_channel_not_found"),
        (PlatformError("slack conversations.list failed: invalid_auth"), 409, "chat_app_connection_not_ready"),
        (PlatformError("slack conversations.list: ConnectTimeout"), 502, "chat_app_unavailable"),
    ],
)
def test_slack_refusals_become_codes_desktop_can_act_on(error, status, code):
    failed = _slack_failed(error)
    assert (failed.status_code, failed.detail) == (status, {"code": code})


class Slack:
    required_scopes = frozenset({"chat:write", "channels:join", "users:read.email"})

    def __init__(self):
        self.joined = []

    async def list_channels(self, credential, team):
        assert credential == "xoxb-1"
        return [
            {"id": "C02KYOTO", "name": "kyoto-trip", "private": False, "member": False, "members": 5},
            {"id": "C01GENERAL", "name": "general", "private": False, "member": True, "members": 40},
        ], True

    async def channel_info(self, credential, team, channel):
        return {"id": channel, "name": "general", "private": False, "member": False, "archived": True}

    async def join(self, credential, team, channel):
        self.joined.append(channel)


def service(workspace):
    repository = Mock()
    repository.human.side_effect = lambda action, user, **payload: (
        workspace if action == "slack_connection" else {"id": "chat"}
    )
    slack = Slack()
    return ChatAppService(repository, {"slack": slack}), slack, repository


def workspace(**changes):
    return {
        "id": CONNECTION,
        "external_id": "T1",
        "display_name": "Acme",
        "secret": credentials.seal("xoxb-1"),
        "granted_scopes": ["chat:write"],
        "bound": {"C01GENERAL": {"here": False, "state": "active", "conversation_id": None}},
        **changes,
    }


def test_channels_are_sorted_filtered_and_say_what_is_missing(secrets):
    chats, _, _ = service(workspace())
    listed = asyncio.run(chats.channels("u", "p", CONNECTION))
    assert [c["name"] for c in listed["channels"]] == ["general", "kyoto-trip"]
    assert listed["channels"][0]["bound"] == {"here": False, "state": "active", "conversation_id": None}
    assert listed["missing_scopes"] == ["channels:join", "users:read.email"]
    only = asyncio.run(chats.channels("u", "p", CONNECTION, " #Kyo "))
    assert [c["id"] for c in only["channels"]] == ["C02KYOTO"]


def test_a_channel_of_another_project_or_an_archived_one_is_not_joined(secrets):
    chats, slack, repository = service(workspace())
    with pytest.raises(HTTPException) as taken:
        asyncio.run(chats.bind("u", "p", BindChannel(connection_id=CONNECTION, channel_id="C01GENERAL")))
    assert taken.value.detail == {"code": "chat_app_channel_taken"}
    with pytest.raises(HTTPException) as archived:
        asyncio.run(chats.bind("u", "p", BindChannel(connection_id=CONNECTION, channel_id="C09OLD")))
    assert archived.value.detail == {"code": "chat_app_channel_archived"}
    assert slack.joined == []
    assert [call.args[0] for call in repository.human.call_args_list] == ["slack_connection"] * 2


def test_only_slack_channel_ids_are_accepted():
    with pytest.raises(ValueError):
        BindChannel(connection_id=CONNECTION, channel_id="D123")  # a direct message
    with pytest.raises(ValueError):
        BindChannel(connection_id=CONNECTION, channel_id="C01GENERAL", who_can_ask="everyone")
