"""Slack the way people expect it, on real PostgreSQL and PostgREST, with the
real AgentService and a fake Slack (artifact ade-slack-connect v1, "best"):

- pick a channel in PuppyOne and the Agent is in it, with no code and no knock;
- project members can ask, matched to PuppyOne accounts by email;
- a thread continues without a mention, but only a thread it works in;
- the owner approves a step right in Slack; nobody else can;
- it speaks the chat's language;
- removed from the channel, it stops there;
- picked again after that ("Add again"), it answers there once more.
"""

import asyncio
import base64
import json
from dataclasses import dataclass, field
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException

from src.config import settings
from src.platform.agent.runtime.control.admission import Admission
from src.platform.agent.runtime.persistence.commands import RunRepository
from src.platform.agent.service import AgentService
from src.platform.authorization.factory import build_authorization_service
from src.platform.chat_apps import codes, credentials
from src.platform.chat_apps.gateway import Gateway
from src.platform.chat_apps.platforms.slack.platform import REQUIRED_SCOPES
from src.platform.chat_apps.ports import Inbound
from src.platform.chat_apps.repository import ChatAppRepository
from src.platform.chat_apps.schemas import BindChannel, ChangeChat
from src.platform.chat_apps.service import ChatAppService
from src.platform.chat_apps.webhook_router import store
from tests.platform.chat_apps.native.support import member, project
from tests.platform.chat_apps.unit.support import FakePlatform

KEY = base64.b64encode(bytes(range(32))).decode()  # a fixed test key, made here
TOKEN = "xoxb-test-placeholder"


@dataclass
class FakeSlack(FakePlatform):
    """Records messages like every fake platform, and holds a workspace."""

    name: str = "slack"
    required_scopes: frozenset = REQUIRED_SCOPES
    channels: dict = field(default_factory=dict)
    joined: list = field(default_factory=list)
    #: Slack user id -> the email on their Slack profile.
    emails: dict = field(default_factory=dict)
    #: Slack user id -> display name returned by users.info (or Exception to simulate failure).
    names: dict = field(default_factory=dict)

    async def user_email(self, target, user):
        assert target.credential == TOKEN
        return self.emails.get(user)

    async def user_name(self, target, user):
        assert target.credential == TOKEN
        value = self.names.get(user)
        if isinstance(value, Exception):
            raise value
        return value

    async def find_user(self, credential, team, email):
        return next((user for user, known in self.emails.items() if known == email), None)

    async def list_channels(self, credential, team):
        return [dict(channel) for channel in self.channels.values()], True

    async def channel_info(self, credential, team, channel):
        return dict(self.channels[channel]) | {"archived": False}

    async def join(self, credential, team, channel):
        assert credential == TOKEN
        self.joined.append(channel)
        self.channels[channel]["member"] = True


@pytest.fixture(scope="module")
def client(db):
    from postgrest import SyncPostgrestClient

    from src.infra.supabase.instrumentation import DatabaseTransport
    from tests.agent.runtime.owned_http import owned_http_service

    with (
        owned_http_service("postgrest", database_url=db.url) as url,
        httpx.Client(trust_env=False, transport=DatabaseTransport(path_prefix="/")) as http,
    ):
        yield SyncPostgrestClient(url, http_client=http)


@pytest.fixture
def world(db, client, monkeypatch):
    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", True)
    monkeypatch.setattr(settings, "CLOUD_AGENT_DEFAULT_MODEL", "fixture-model")
    monkeypatch.setattr(settings, "CHAT_APPS_CODE_HASH_SECRET", "chat-code-hash-test-placeholder")
    monkeypatch.setattr(settings, "CHAT_APPS_ENCRYPTION_KEY", KEY)
    project_id, owner, org = project(db)
    mia = member(db, project_id, org, "editor")
    vic = member(db, project_id, org, "viewer")
    # Earlier tests' pending rows must not leak into this one.
    db.sql(
        "UPDATE chat_app_inbox SET state='done' WHERE state<>'done';"
        "UPDATE chat_app_replies SET state='done' WHERE state IN ('pending','active');"
    )
    emails = {}
    for slack_user, user in (("U-ALEX", owner), ("U-MIA", mia), ("U-VIC", vic)):
        emails[slack_user] = f"{slack_user.lower()}-{user[:8]}@example.test"
        db.sql(
            f"UPDATE auth.users SET email='{emails[slack_user]}', email_confirmed_at=now() "
            f"WHERE id='{user}'"
        )
    emails["U-ZED"] = f"zed-{uuid4().hex[:8]}@elsewhere.test"  # no PuppyOne account
    db.sql(f"""INSERT INTO public.access_surfaces(id,project_id,org_id,kind,name,created_by)
               VALUES ('{uuid4()}','{project_id}','{org}','agent','Agent','{owner}')""")
    team = f"T{uuid4().hex[:10].upper()}"
    channel = f"C{uuid4().hex[:10].upper()}"
    private = f"G{uuid4().hex[:10].upper()}"
    repository = ChatAppRepository(client)
    runs = RunRepository(client)

    class Workbenches:  # the interactive workspace exists; machines are the executor's
        def admit(self, context, identity=None):
            return {"id": None, "target_ref": "refs/heads/main"}

    agents = AgentService(
        runs, Admission(runs, build_authorization_service(client)), workbenches=Workbenches()
    )
    slack = FakeSlack(emails=emails)
    slack.channels = {
        channel: {"id": channel, "name": "kyoto-trip", "private": False, "member": False},
        private: {"id": private, "name": "family-plans", "private": True, "member": False},
    }
    state = f"install-{uuid4()}"
    repository.human(
        "start_link",
        owner,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=codes.code_hash(state),
    )
    installed = repository.gateway(
        "install_slack",
        "test",
        code_hash=codes.code_hash(state),
        external_id=team,
        display_name="Acme",
        secret=credentials.seal(TOKEN),
        installer_external_id="U-ALEX",
        scopes=sorted(REQUIRED_SCOPES),
    )
    service = ChatAppService(repository, {"slack": slack}, agents)

    def bind(chat=channel, user=owner, project=project_id, **values):
        body = BindChannel(connection_id=installed["id"], channel_id=chat, **values)
        return asyncio.run(service.bind(user, project, body))

    def gateway():
        return Gateway(
            repository,
            agents,
            {"slack": slack},
            worker=f"gateway-{uuid4().hex[:6]}",
            web_origin="https://web.example.test",
        )

    def drain(g):
        async def run():
            for _ in range(50):
                if not (await g.inbox_once() or await g.reply_once()):
                    return
            raise AssertionError(f"gateway did not settle: {dict(g.stats)}")

        asyncio.run(run())

    def say(ts, text, user="U-MIA", thread=None, unaddressed=False, label="auto"):
        asker_label = user[2:].title() if label == "auto" else label
        event = Inbound(
            platform="slack",
            message_key=f"{team}:{channel}:{ts}",
            via="message",
            kind="question",
            external_chat_id=channel,
            account_id=team,
            asker_external_id=user,
            asker_label=asker_label,
            text=text,
            message_id=ts,
            external_thread_key=thread or ts,
            unaddressed=unaddressed,
        )
        return store(repository, [event])

    def press(kind, value, user):
        event = Inbound(
            platform="slack",
            message_key=f"act:{uuid4()}",
            via="action",
            kind=kind,
            external_chat_id=channel,
            account_id=team,
            asker_external_id=user,
            action_value=value,
        )
        return store(repository, [event])

    def runs_of_project():
        return json.loads(
            db.sql(
                "SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY created_at),'[]') FROM agent_runs r "
                f"WHERE project_id='{project_id}'"
            )
        )

    def move(run_id, state, text=None, tool=None):
        db.sql(
            f"UPDATE agent_runs SET state='{state}', updated_at=now()"
            + (f", snapshot=snapshot||'{json.dumps({'text': text})}'::jsonb" if text else "")
            + f" WHERE id='{run_id}'"
        )
        call = None
        if tool:
            call = str(uuid4())
            db.sql(
                "INSERT INTO agent_run_tools(run_id,call_id,name,input,state) VALUES "
                f"('{run_id}','{call}','{tool[0]}','{json.dumps(tool[1])}'::jsonb,'{tool[2]}')"
            )
        db.sql("UPDATE chat_app_replies SET next_attempt_at=NULL")
        return call

    return locals()


def test_picking_a_channel_puts_the_agent_in_at_once(world):
    w = world
    listed = asyncio.run(w["service"].channels(w["owner"], w["project_id"], w["installed"]["id"]))
    assert [c["name"] for c in listed["channels"]] == ["family-plans", "kyoto-trip"]
    assert listed["missing_scopes"] == [] and listed["workspace_name"] == "Acme"
    assert all(c["bound"] is None for c in listed["channels"])

    chat = w["bind"](locale="zh")
    assert chat["state"] == "active" and chat["display_name"] == "#kyoto-trip"
    assert chat["who_can_ask"] == "members" and chat["locale"] == "zh"
    assert chat["owner_known"] is True  # the installer's Slack account
    assert w["slack"].joined == [w["channel"]]

    w["drain"](w["gateway"]())
    target, hello = w["slack"].sent[-1]
    assert target.locale == "zh" and hello.final
    assert hello.text.startswith("大家好，我是 PuppyOne，在「My project」这台云电脑上干活")
    assert "同一个 thread 里接着说，不用再 @" in hello.text
    assert "项目成员都能叫我；有风险的改动由 Alex 批准" in hello.text
    assert hello.button == (
        "在 PuppyOne 打开",
        f"https://web.example.test/open/projects/{w['project_id']}",
    )

    # Picked again: nothing changes and nothing more is said.
    sent = len(w["slack"].sent)
    assert w["bind"](locale="zh")["id"] == chat["id"]
    w["drain"](w["gateway"]())
    assert len(w["slack"].sent) == sent and w["slack"].joined == [w["channel"]]
    listed = asyncio.run(w["service"].channels(w["owner"], w["project_id"], w["installed"]["id"]))
    bound = {c["name"]: c["bound"] for c in listed["channels"]}
    assert bound["kyoto-trip"] == {
        "here": True,
        "state": "active",
        "removed": False,
        "conversation_id": chat["id"],
    }
    assert asyncio.run(
        w["service"].channels(w["owner"], w["project_id"], w["installed"]["id"], "#KYO")
    )["channels"][0]["name"] == "kyoto-trip"


def test_a_private_channel_needs_invite_and_a_taken_one_is_refused(world, db):
    w = world
    with pytest.raises(HTTPException) as refused:
        w["bind"](chat=w["private"])
    assert refused.value.status_code == 409
    assert refused.value.detail == {"code": "chat_app_channel_private"}

    w["bind"]()
    other = str(uuid4())
    db.sql(f"""
      BEGIN;
      INSERT INTO public.projects(id,name,org_id,created_by,lifecycle_status)
        VALUES ('{other}','Other','{w['org']}','{w['owner']}','ready');
      INSERT INTO public.project_members(project_id,org_id,user_id,role)
        VALUES ('{other}','{w['org']}','{w['owner']}','admin');
      COMMIT;
    """)
    with pytest.raises(HTTPException) as taken:
        w["bind"](project=other)
    assert taken.value.status_code == 409
    assert taken.value.detail == {"code": "chat_app_channel_taken"}
    # The database refuses it too, whatever the API process thought.
    with pytest.raises(HTTPException) as raced:
        w["repository"].human(
            "bind",
            w["owner"],
            project_id=other,
            platform="slack",
            connection_id=w["installed"]["id"],
            external_chat_id=w["channel"],
        )
    assert raced.value.detail == {"code": "chat_app_channel_taken"}
    # A viewer cannot pick channels at all.
    with pytest.raises(HTTPException) as viewer:
        w["bind"](user=w["vic"])
    assert viewer.value.status_code == 403


def test_project_members_ask_by_email_and_others_are_told_once(world, db):
    w = world
    w["bind"]()
    g = w["gateway"]()
    w["drain"](g)
    assert w["say"]("1700000001.000100", "change the price to 29", user="U-MIA") == 1
    w["drain"](g)
    [run] = w["runs_of_project"]()
    assert run["user_id"] == w["owner"]  # the Run is the owner's, on the owner's computer
    assert run["prompt"] == "[Slack · #kyoto-trip · Mia]\nchange the price to 29"

    w["say"]("1700000001.000200", "and delete the old plan", user="U-VIC")  # a viewer
    w["drain"](g)
    assert w["slack"].sent[-1][1].text == "Only members of this project can ask me here."
    w["say"]("1700000001.000300", "hello?", user="U-ZED")  # no PuppyOne account
    w["drain"](g)
    assert w["slack"].sent[-1][1].text == "Only members of this project can ask me here."
    sent = len(w["slack"].sent)
    w["say"]("1700000001.000400", "hello??", user="U-ZED")
    w["drain"](g)
    assert len(w["slack"].sent) == sent  # once an hour per person
    assert len(w["runs_of_project"]()) == 1
    # Each person was looked up once and is remembered for a day, emails not kept.
    assert g.stats["people_looked_up"] == 3
    people = db.json(
        "SELECT jsonb_object_agg(external_user_id, user_id) FROM chat_app_people "
        f"WHERE connection_id='{w['installed']['id']}'"
    )
    assert people == {"U-MIA": w["mia"], "U-VIC": w["vic"], "U-ZED": None}
    db.sql("UPDATE chat_app_people SET checked_at = now() - interval '2 days'")
    w["repository"].gateway("scrub", "test")  # the gateway's hourly clean-up
    assert db.sql("SELECT count(*) FROM chat_app_people") == "0"


def test_a_thread_continues_without_a_mention_only_where_it_works(world, db):
    w = world
    w["bind"]()
    g = w["gateway"]()
    w["drain"](g)
    # People talking in a thread it never joined: not even stored.
    assert w["say"]("1700000002.000200", "lunch?", thread="1700000002.000100", unaddressed=True) == 0
    assert db.sql(
        f"SELECT count(*) FROM chat_app_inbox WHERE external_chat_id='{w['channel']}' "
        "AND payload->>'text' = 'lunch?'"
    ) == "0"

    w["say"]("1700000003.000100", "draft the plan", user="U-ALEX")  # a mention starts it
    w["drain"](g)
    [first] = w["runs_of_project"]()
    w["move"](first["id"], "succeeded", text="Here is the plan.")
    w["drain"](g)
    final = w["slack"].edits[-1][1]
    assert final.text.endswith("Reply in this thread to continue.")

    assert w["say"]("1700000003.000300", "add day 3", thread="1700000003.000100", unaddressed=True) == 1
    w["drain"](g)
    first, second = w["runs_of_project"]()
    assert second["session_id"] == first["session_id"]
    assert second["prompt"] == "[Slack · #kyoto-trip · Mia]\nadd day 3"

    # Someone who may not ask, talking in that thread: quietly ignored.
    sent = len(w["slack"].sent)
    w["say"]("1700000003.000400", "nice", user="U-ZED", thread="1700000003.000100", unaddressed=True)
    w["drain"](g)
    assert len(w["slack"].sent) == sent and len(w["runs_of_project"]()) == 2
    # Muted there: nothing more is stored.
    db.sql(
        "UPDATE chat_app_threads SET muted = true WHERE external_thread_key = '1700000003.000100'"
    )
    assert w["say"]("1700000003.000500", "more", thread="1700000003.000100", unaddressed=True) == 0


def test_the_owner_approves_in_slack_and_nobody_else_can(world, db):
    w = world
    w["bind"](locale="zh")
    g = w["gateway"]()
    w["drain"](g)
    w["say"]("1700000004.000100", "清理旧文件", user="U-ALEX")
    w["drain"](g)
    [run] = w["runs_of_project"]()
    call = w["move"](run["id"], "waiting_approval", tool=("bash", {"command": "rm old.md"}, "waiting"))
    w["drain"](g)
    waiting = w["slack"].edits[-1][1]
    reply = db.sql(f"SELECT id FROM chat_app_replies WHERE run_id='{run['id']}'")
    assert waiting.text == "需要 Alex 同意：bash rm old.md"
    assert waiting.approval == (reply, call) and waiting.stop_reply_id == reply

    w["press"]("approve", f"allow|{reply}|{call}", "U-MIA")
    w["drain"](g)
    assert w["slack"].notices[-1][1] == "只有 Alex 能同意这一步。"
    assert db.sql(f"SELECT state FROM agent_run_tools WHERE call_id='{call}'") == "waiting"

    w["press"]("approve", f"allow|{reply}|{call}", "U-ALEX")
    w["drain"](g)
    assert db.sql(f"SELECT state FROM agent_run_tools WHERE call_id='{call}'") == "approved"
    w["press"]("approve", f"deny|{reply}|{call}", "U-ALEX")  # changed their mind too late
    w["drain"](g)
    assert w["slack"].notices[-1][1] == "这一步已经处理过了。"
    assert db.sql(f"SELECT state FROM agent_run_tools WHERE call_id='{call}'") == "approved"


def test_language_and_who_can_ask_change_later_and_removal_stops_it(world, db):
    w = world
    chat = w["bind"](who_can_ask="owner")
    service = w["service"]
    changed = service.change(
        w["owner"], w["project_id"], chat["id"], ChangeChat(locale="zh", who_can_ask="anyone")
    )
    assert changed["locale"] == "zh" and changed["who_can_ask"] == "anyone"
    with pytest.raises(HTTPException) as bad:
        w["repository"].human(
            "update", w["owner"], project_id=w["project_id"], conversation_id=chat["id"], locale="fr"
        )
    assert bad.value.status_code == 422

    store(
        w["repository"],
        [
            Inbound(
                platform="slack",
                message_key=f"{w['team']}:Ev{uuid4().hex}",
                via="membership",
                kind="left",
                external_chat_id=w["channel"],
                account_id=w["team"],
            )
        ],
    )
    w["drain"](w["gateway"]())
    assert db.sql(
        f"SELECT stopped_reason FROM chat_app_conversations WHERE id='{chat['id']}'"
    ) == "removed_there"



def test_removed_from_the_channel_then_picked_again_answers_again(world, db):
    """Desktop's "Add again" opens the picker; picking the same channel must
    bring the same chat back, not leave it saying it has paused."""
    w = world
    chat = w["bind"]()
    g = w["gateway"]()
    w["drain"](g)
    store(
        w["repository"],
        [
            Inbound(
                platform="slack",
                message_key=f"{w['team']}:Ev{uuid4().hex}",
                via="membership",
                kind="left",
                external_chat_id=w["channel"],
                account_id=w["team"],
            )
        ],
    )
    w["drain"](g)
    w["slack"].channels[w["channel"]]["member"] = False  # Slack took it out
    listed = asyncio.run(w["service"].channels(w["owner"], w["project_id"], w["installed"]["id"]))
    bound = {c["name"]: c["bound"] for c in listed["channels"]}["kyoto-trip"]
    assert bound["here"] is True and bound["removed"] is True  # Desktop offers it again

    again = w["bind"](locale="zh", who_can_ask="owner")
    assert again["id"] == chat["id"] and again["state"] == "active"
    assert again["stopped_reason"] is None
    assert again["locale"] == "zh" and again["who_can_ask"] == "owner"
    assert w["slack"].joined == [w["channel"], w["channel"]]  # it joined the channel again
    w["drain"](g)
    hello = w["slack"].sent[-1][1]
    assert hello.text.startswith("大家好，我是 PuppyOne") and hello.final

    # It answers again: the owner's question starts a Run, no "paused" notice.
    sent = len(w["slack"].sent)
    w["say"]("1700000009.000100", "what is in Context?", user="U-ALEX")
    w["drain"](g)
    assert len(w["runs_of_project"]()) == 1
    assert all("暂停" not in m.text for _, m in w["slack"].sent[sent:])
    listed = asyncio.run(w["service"].channels(w["owner"], w["project_id"], w["installed"]["id"]))
    assert {c["name"]: c["bound"] for c in listed["channels"]}["kyoto-trip"]["removed"] is False

    # Picked once more while it is fine: still nothing changes, nothing said.
    sent = len(w["slack"].sent)
    assert w["bind"](locale="zh", who_can_ask="owner")["id"] == chat["id"]
    w["drain"](g)
    assert len(w["slack"].sent) == sent

def test_slack_asker_name_is_resolved_and_failure_never_drops_message(world, db):
    from src.platform.chat_apps.ports import PlatformError

    w = world
    w["bind"](locale="zh")
    w["slack"].names = {
        "U-ALEX": "小林",
        "U-MIA": PlatformError("slack users.info failed: internal_error"),
    }
    g = w["gateway"]()
    w["drain"](g)

    # Normal Slack message has no asker_label in the webhook event: gateway fills it in.
    assert w["say"]("1700000010.000100", "把第三天改成岚山", user="U-ALEX", label=None) == 1
    w["drain"](g)
    [first] = w["runs_of_project"]()
    assert first["prompt"] == "[Slack · #kyoto-trip · 小林]\n把第三天改成岚山"
    listed = w["service"].list_sessions(w["owner"], w["project_id"])
    assert listed["runs"][0]["asker_label"] == "小林"
    # Owner with known Slack id can approve in Slack; editor cannot.
    assert listed["sessions"][0]["can_approve_in_chat"] is True
    teammate_listed = w["service"].list_sessions(w["mia"], w["project_id"])
    assert teammate_listed["sessions"][0]["can_approve_in_chat"] is False

    # Name lookup failure leaves asker_label empty and NEVER drops the message.
    w["move"](first["id"], "succeeded", text="改好了")
    w["drain"](g)
    assert (
        w["say"](
            "1700000010.000200",
            "酒店也换到岚山附近",
            user="U-MIA",
            thread="1700000010.000100",
            label=None,
        )
        == 1
    )
    w["drain"](g)
    runs = w["runs_of_project"]()
    assert len(runs) == 2
    assert runs[1]["prompt"] == "[Slack · #kyoto-trip · someone]\n酒店也换到岚山附近"

    # Clearing owner_external_id disables approving in Slack.
    db.sql(f"UPDATE chat_app_conversations SET owner_external_id = NULL WHERE project_id='{w['project_id']}'")
    after = w["service"].list_sessions(w["owner"], w["project_id"])
    assert after["sessions"][0]["can_approve_in_chat"] is False
