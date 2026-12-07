"""Native PostgreSQL 17 tests for Phase 1 bidirectional sync, controls, and Desktop session APIs.

Covers:
- ADE turn on a synced thread is discovered by sync_runs and relayed with speaker attribution;
- IM-originated run never echoes back as a second reply;
- `unsync` control word stops forwarding subsequent ADE turns;
- Re-enabling sync via `set_sync` never backfills turns created while sync was off;
- `!aside`, `mute`, and `unmute` control words;
- `list_sessions` returns chat-origin sessions and IM-originated run attributions;
- `set_sync` enforces admin-only role checks while `list_sessions` allows any project member.
"""

import asyncio
import json
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException

from src.config import settings
from src.platform.agent.runtime.control.admission import Admission
from src.platform.agent.runtime.control.models import SubmitRun
from src.platform.agent.runtime.persistence.commands import RunRepository
from src.platform.agent.service import AgentService
from src.platform.authorization.factory import build_authorization_service
from src.platform.chat_apps import codes
from src.platform.chat_apps.gateway import Gateway
from src.platform.chat_apps.ports import AttachmentRef, DownloadedMedia, Inbound, PlatformError
from src.platform.chat_apps.repository import ChatAppRepository
from src.platform.chat_apps.schemas import SetSessionSync
from src.platform.chat_apps.service import ChatAppService
from src.platform.chat_apps.webhook_router import store
from tests.platform.chat_apps.native.support import member, project
from tests.platform.chat_apps.unit.support import FakePlatform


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
    project_id, owner, org = project(db)
    db.sql(
        f"UPDATE public.profiles SET display_name = 'Alex' WHERE user_id = '{owner}';"
        "UPDATE chat_app_inbox SET state='done' WHERE state<>'done';"
        "UPDATE chat_app_replies SET state='done' WHERE state IN ('pending','active');"
    )
    db.sql(
        f"INSERT INTO public.access_surfaces(id,project_id,org_id,kind,name,created_by) "
        f"VALUES ('{uuid4()}','{project_id}','{org}','agent','Agent','{owner}')"
    )
    chat = f"-{uuid4().int % 10**9}"
    repository = ChatAppRepository(client)
    runs = RunRepository(client)

    class Workbenches:
        def admit(self, context, identity=None):
            return {"id": None, "target_ref": "refs/heads/main"}

    agents = AgentService(
        runs, Admission(runs, build_authorization_service(client)), workbenches=Workbenches()
    )
    platform = FakePlatform()
    service = ChatAppService(repository, {"telegram": platform}, agents)

    repository.human(
        "start_link",
        owner,
        project_id=project_id,
        platform="telegram",
        purpose="knock",
        code_hash=codes.code_hash(f"knock{chat}"),
    )
    knocked = repository.gateway(
        "knock",
        "test",
        platform="telegram",
        code_hash=codes.code_hash(f"knock{chat}"),
        external_chat_id=chat,
        chat_kind="group",
        display_name="Launch Squad",
        owner_external_id="tg-alex",
    )
    repository.human(
        "decide",
        owner,
        project_id=project_id,
        conversation_id=knocked["conversation_id"],
        decision="allow",
    )

    def gateway(name="gateway-a"):
        return Gateway(
            repository,
            agents,
            {"telegram": platform},
            worker=name,
            web_origin="https://web.example.test",
            mentions={"telegram": "@PuppyOneBot"},
        )

    def ask(message_id, text, *, asker="tg-alex", reply_to=None):
        event = Inbound(
            platform="telegram",
            message_key=f"{chat}:{message_id}",
            via="message",
            kind="question",
            external_chat_id=chat,
            asker_external_id=asker,
            asker_label="Alex" if asker == "tg-alex" else "Mia",
            text=text,
            message_id=str(message_id),
            external_thread_key=str(reply_to or message_id),
        )
        return store(repository, [event])

    def drain(g):
        async def run():
            for _ in range(50):
                if not (await g.inbox_once() or await g.reply_once()):
                    return
            raise AssertionError(f"gateway did not settle: {dict(g.stats)}")

        asyncio.run(run())

    def move(run_id, state, text=None):
        db.sql(
            f"UPDATE agent_runs SET state='{state}', updated_at=now()"
            + (f", snapshot=snapshot||'{json.dumps({'text': text})}'::jsonb" if text else "")
            + f" WHERE id='{run_id}'"
        )
        db.sql("UPDATE chat_app_replies SET next_attempt_at=NULL")

    drain(gateway())  # welcome message
    platform.sent.clear()
    platform.edits.clear()

    return {
        "db": db,
        "project_id": project_id,
        "owner": owner,
        "org": org,
        "chat": chat,
        "repository": repository,
        "agents": agents,
        "service": service,
        "platform": platform,
        "gateway": gateway,
        "ask": ask,
        "drain": drain,
        "move": move,
    }


def test_ade_turn_syncs_to_thread_without_echo_and_lists_session_metadata(world):
    g = world["gateway"]()
    # 1. Start a thread from IM.
    world["ask"](101, "Update pricing.md")
    world["drain"](g)
    runs = json.loads(
        world["db"].sql(
            f"SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY created_at),'[]') "
            f"FROM agent_runs r WHERE project_id='{world['project_id']}'"
        )
    )
    assert len(runs) == 1
    im_run_id = runs[0]["id"]
    session_id = runs[0]["session_id"]
    world["move"](im_run_id, "succeeded", text="Pricing updated from IM.")
    world["drain"](g)
    assert len(world["platform"].sent) == 1

    # Running sync_once again MUST NOT echo the IM-originated run.
    assert asyncio.run(g.sync_once()) == 0
    world["drain"](g)
    assert len(world["platform"].sent) == 1

    # 2. A teammate continues that session from ADE (PuppyOne).
    teammate = member(world["db"], world["project_id"], world["org"], "editor")
    world["db"].sql(f"UPDATE public.profiles SET display_name = 'Mia' WHERE user_id = '{teammate}'")
    ade_run = world["agents"].submit(
        teammate,
        SubmitRun(
            project_id=world["project_id"],
            session_id=session_id,
            request_id=uuid4(),
            prompt="Also check the annual tier",
        ),
        interactive=True,
    )
    world["drain"](g)
    assert len(world["platform"].sent) == 2
    target, first_msg = world["platform"].sent[-1]
    assert target.external_thread_key == "101"
    assert "Mia (in PuppyOne): Also check the annual tier" in first_msg.text

    world["move"](ade_run["id"], "succeeded", text="Annual tier looks good.")
    world["drain"](g)
    final_msg = world["platform"].edits[-1][1]
    assert final_msg.text.startswith("Mia (in PuppyOne): Also check the annual tier\n\nAnnual tier looks good.")
    assert final_msg.final is True

    # Running sync_once again MUST NOT create a second reply for the ADE run.
    assert asyncio.run(g.sync_once()) == 0
    reply_count = int(
        world["db"].sql(
            f"SELECT count(*) FROM chat_app_replies WHERE run_id = '{ade_run['id']}'"
        )
    )
    assert reply_count == 1

    # 3. list_sessions works for editors (AGENT_READ) and surfaces sessions + IM runs.
    listed = world["service"].list_sessions(teammate, world["project_id"])
    assert listed["can_manage"] is False
    assert len(listed["sessions"]) == 1
    assert listed["sessions"][0]["session_id"] == session_id
    assert listed["sessions"][0]["platform"] == "telegram"
    assert listed["sessions"][0]["synced"] is True
    assert listed["sessions"][0]["active"] is True
    assert len(listed["runs"]) == 1
    assert listed["runs"][0]["run_id"] == im_run_id
    assert listed["runs"][0]["asker_label"] == "Alex"
    assert listed["runs"][0]["platform"] == "telegram"

    # Editors cannot toggle sync (AGENT_MANAGE required).
    with pytest.raises(HTTPException) as exc:
        world["service"].set_sync(teammate, world["project_id"], session_id, SetSessionSync(synced=False))
    assert exc.value.status_code == 403


def test_unsync_stops_forwarding_and_resync_never_backfills_history(world):
    g = world["gateway"]()
    world["ask"](201, "Initial IM question")
    world["drain"](g)
    first_run = json.loads(
        world["db"].sql(
            f"SELECT to_jsonb(r) FROM agent_runs r WHERE project_id='{world['project_id']}' LIMIT 1"
        )
    )
    session_id = first_run["session_id"]
    world["move"](first_run["id"], "succeeded", text="Initial done.")
    world["drain"](g)
    sent_before = len(world["platform"].sent)

    # Say `unsync` in the thread.
    world["ask"](202, "unsync", reply_to=201)
    world["drain"](g)
    assert len(world["platform"].sent) == sent_before + 1
    assert "Sync turned off" in world["platform"].sent[-1][1].text

    # An ADE turn while unsynced MUST NOT be forwarded.
    hidden_run = world["agents"].submit(
        world["owner"],
        SubmitRun(
            project_id=world["project_id"],
            session_id=session_id,
            request_id=uuid4(),
            prompt="Secret draft while unsynced",
        ),
        interactive=True,
    )
    world["move"](hidden_run["id"], "succeeded", text="Draft saved.")
    world["drain"](g)
    assert len(world["platform"].sent) == sent_before + 1

    # Re-enable sync via Desktop API; old hidden_run MUST NOT be backfilled.
    updated = world["service"].set_sync(
        world["owner"], world["project_id"], session_id, SetSessionSync(synced=True)
    )
    assert updated["synced"] is True
    assert asyncio.run(g.sync_once()) == 0
    world["drain"](g)
    assert len(world["platform"].sent) == sent_before + 1

    # A NEW ADE turn after re-enabling sync IS forwarded.
    after_run = world["agents"].submit(
        world["owner"],
        SubmitRun(
            project_id=world["project_id"],
            session_id=session_id,
            request_id=uuid4(),
            prompt="Final check after re-enabling sync",
        ),
        interactive=True,
    )
    world["move"](after_run["id"], "succeeded", text="All clear.")
    world["drain"](g)
    assert len(world["platform"].sent) == sent_before + 2
    assert "Final check after re-enabling sync" in world["platform"].sent[-1][1].text


def test_aside_mute_and_unmute_control_words(world):
    g = world["gateway"]()
    # !aside is silently dropped without creating a Run or sending a message.
    world["ask"](301, "!aside hey team let me think")
    world["drain"](g)
    assert len(world["platform"].sent) == 0

    # mute silences the thread; ordinary questions are dropped until unmute.
    world["ask"](302, "mute", reply_to=301)
    world["drain"](g)
    assert len(world["platform"].sent) == 1
    assert "Muted" in world["platform"].sent[-1][1].text

    world["ask"](303, "do something while muted", reply_to=301)
    world["drain"](g)
    assert len(world["platform"].sent) == 1
    run_count = int(
        world["db"].sql(f"SELECT count(*) FROM agent_runs WHERE project_id='{world['project_id']}'")
    )
    assert run_count == 0

    world["ask"](304, "unmute", reply_to=301)
    world["drain"](g)
    assert len(world["platform"].sent) == 2
    assert "Unmuted" in world["platform"].sent[-1][1].text

    world["ask"](305, "now answer this", reply_to=301)
    world["drain"](g)
    run_count = int(
        world["db"].sql(f"SELECT count(*) FROM agent_runs WHERE project_id='{world['project_id']}'")
    )
    assert run_count == 1


def test_media_download_unsupported_notice_and_outbound_screenshot_upload(world):
    import base64

    png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-fake-png"
    jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF-last-shot"

    class MediaFakePlatform(FakePlatform):
        def __init__(self):
            super().__init__()
            self.downloaded = []
            self.uploaded = []
            self.fail_scope = False

        async def download_file(self, target, attachment, *, max_bytes):
            self.downloaded.append((target.external_chat_id, attachment.id, max_bytes))
            if self.fail_scope:
                raise PlatformError("slack file download failed: missing_scope")
            return DownloadedMedia(name=attachment.name, mime_type=attachment.mime_type, data=png)

        async def upload_image(self, target, *, filename, mime_type, data, comment=None):
            self.uploaded.append((target.external_chat_id, target.external_thread_key, filename, mime_type, data))
            return "F-UP-1"

    media_platform = MediaFakePlatform()
    submitted_requests = []
    real_submit = world["agents"].submit

    def spy_submit(user_id, request, **kwargs):
        submitted_requests.append(request)
        return real_submit(user_id, request, **kwargs)

    class SpyAgents:
        def __init__(self, inner):
            self._inner = inner

        def submit(self, user_id, request, **kwargs):
            return spy_submit(user_id, request, **kwargs)

        def snapshot(self, *args, **kwargs):
            return self._inner.snapshot(*args, **kwargs)

        def command(self, *args, **kwargs):
            return self._inner.command(*args, **kwargs)

    g = Gateway(
        world["repository"],
        SpyAgents(world["agents"]),
        {"telegram": media_platform},
        worker="gateway-media",
        web_origin="https://web.example.test",
        mentions={"telegram": "@PuppyOneBot"},
    )

    # 1. Inbound image + unsupported PDF + text: image passed into SubmitRun, PDF gets explicit notice.
    img_ref = AttachmentRef(
        id="F1",
        name="ui.png",
        mime_type="image/png",
        size=len(png),
        url="https://files.slack.com/files-pri/T1-F1/ui.png",
    )
    pdf_ref = AttachmentRef(
        id="F2",
        name="brief.pdf",
        mime_type="application/pdf",
        size=4096,
        url="https://files.slack.com/files-pri/T1-F2/brief.pdf",
    )
    store(
        world["repository"],
        [
            Inbound(
                platform="telegram",
                message_key=f"{world['chat']}:401",
                via="message",
                kind="question",
                external_chat_id=world["chat"],
                asker_external_id="tg-alex",
                asker_label="Alex",
                text="Fix the overlap in this screenshot",
                has_attachments=True,
                attachments=(img_ref, pdf_ref),
                message_id="401",
                external_thread_key="401",
            )
        ],
    )
    world["drain"](g)

    assert len(submitted_requests) == 1
    assert len(submitted_requests[0].attachments) == 1
    assert submitted_requests[0].attachments[0].name == "ui.png"
    assert base64.b64decode(submitted_requests[0].attachments[0].data_base64) == png
    assert any("brief.pdf" in msg.text for _, msg in media_platform.sent)

    # 2. When run succeeds with two screenshots in agent_run_tools, gateway uploads ONLY the last screenshot once.
    run_id = world["db"].sql(
        f"SELECT id FROM agent_runs WHERE project_id='{world['project_id']}' ORDER BY created_at DESC LIMIT 1"
    )
    tool1_res = {"pi_result": {"content": [{"type": "image", "mimeType": "image/png", "data": base64.b64encode(png).decode()}]}}
    tool2_res = {"pi_result": {"content": [{"type": "image", "mimeType": "image/jpeg", "data": base64.b64encode(jpeg).decode()}]}}
    world["db"].sql(
        f"INSERT INTO public.agent_run_tools(run_id, call_id, name, input, state, result, updated_at) VALUES "
        f"('{run_id}', 'call-1', 'browser_screenshot', '{{}}'::jsonb, 'completed', '{json.dumps(tool1_res)}'::jsonb, now() - interval '2 seconds'), "
        f"('{run_id}', 'call-2', 'computer_screenshot', '{{}}'::jsonb, 'completed', '{json.dumps(tool2_res)}'::jsonb, now() - interval '1 second');"
        f"UPDATE agent_runs SET state='succeeded', updated_at=now(), "
        f"snapshot=snapshot||'{json.dumps({'text': 'Fixed the overlap.'})}'::jsonb WHERE id='{run_id}';"
    )
    world["db"].sql("UPDATE chat_app_replies SET next_attempt_at=NULL")
    world["drain"](g)

    assert len(media_platform.uploaded) == 1
    chat_id, thread_id, fname, mime, data = media_platform.uploaded[0]
    assert (chat_id, thread_id, fname, mime, data) == (
        world["chat"],
        "401",
        "screenshot.jpg",
        "image/jpeg",
        jpeg,
    )

    # 3. Missing files:read scope on an image-only message notifies reconnect instead of submitting.
    media_platform.fail_scope = True
    store(
        world["repository"],
        [
            Inbound(
                platform="telegram",
                message_key=f"{world['chat']}:402",
                via="message",
                kind="question",
                external_chat_id=world["chat"],
                asker_external_id="tg-alex",
                asker_label="Alex",
                text="",
                has_attachments=True,
                attachments=(img_ref,),
                message_id="402",
                external_thread_key="402",
            )
        ],
    )
    world["drain"](g)
    assert len(submitted_requests) == 1  # not submitted
    assert any("Reconnect Slack" in msg.text for _, msg in media_platform.sent)
