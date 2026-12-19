"""Request shapes of the Desktop routes. Responses are the command functions' JSON."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class StartLink(Strict):
    platform: Literal["telegram", "slack", "wecom"]
    #: Slack: an installed workspace to wait in; WeCom: the connected bot.
    connection_id: UUID | None = None


class ConnectBot(Strict):
    platform: Literal["wecom"] = "wecom"
    bot_id: str = Field(min_length=1, max_length=200)
    secret: str = Field(min_length=1, max_length=2000, repr=False)
    display_name: str | None = Field(default=None, max_length=200)


Locale = Literal["en", "zh"]
WhoCanAsk = Literal["owner", "members", "anyone"]


class Decision(Strict):
    decision: Literal["allow", "deny"]
    #: The language the Agent speaks there (Desktop's own when absent: en).
    locale: Locale | None = None


class BindChannel(Strict):
    """A Slack channel picked in Desktop: picking it lets the Agent in."""

    platform: Literal["slack"] = "slack"
    connection_id: UUID
    channel_id: str = Field(pattern=r"^[CG][A-Z0-9]{2,30}$")
    #: "members": people of this project, matched by their Slack email.
    who_can_ask: Literal["members"] = "members"
    locale: Locale = "en"


class ChangeChat(Strict):
    enabled: bool | None = None
    #: "members" only for Slack, where people are matched by email.
    who_can_ask: WhoCanAsk | None = None
    #: Minutes per UTC day; null = no limit. Absent = unchanged.
    daily_limit_units: int | None = Field(default=None, gt=0, le=24 * 60)
    display_name: str | None = Field(default=None, min_length=1, max_length=64)
    locale: Locale | None = None


class SetSessionSync(Strict):
    synced: bool
