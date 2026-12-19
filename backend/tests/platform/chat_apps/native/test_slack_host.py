"""Exercise the real gateway RPC, including a populated pre-Host upgrade."""

import importlib.util
from uuid import uuid4

import pytest

from tests.platform.chat_apps.native.support import ROOT, CommandError, Database, code, project


@pytest.fixture(scope="module")
def upgraded():
    spec = importlib.util.spec_from_file_location(
        "slack_upgrade_postgres", ROOT / "scripts/testing/native_postgres.py"
    )
    native = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(native)
    migration = ROOT / "supabase/migrations/20261216010000_expand_slack_host_replies.sql"
    with native.native_postgres(through="20261216009999") as cluster:
        db = Database(cluster["url"])
        pid, user, _ = project(db)
        db.human("start_link", user, project_id=pid, platform="slack", purpose="slack_install", code_hash=code(81))
        conn = db.gateway("install_slack", code_hash=code(81), external_id="T1", display_name="Example",
                          secret="fixture", installer_external_id="U1")["id"]
        chat = db.human("bind", user, project_id=pid, platform="slack", connection_id=conn,
                        external_chat_id="C123", display_name="#sales", owner_external_id="U1")
        args = dict(conversation_id=chat["id"], external_thread_key="1700000001.000001")
        old = db.gateway("thread", conversation_id=chat["id"], external_thread_key="old", agent_session_id="old")
        assert old["synced"]
        db.sql("UPDATE chat_app_replies SET state='done';")
        legacy = str(uuid4())
        db.sql(f"""INSERT INTO chat_app_replies(conversation_id,thread_id,run_id,payload,state)
                  VALUES ('{chat['id']}','{old['id']}','{legacy}','{{"origin":"ade"}}','active');""")
        db.sql(native.product_migration_sql(migration))
        assert db.sql(f"SELECT state FROM chat_app_replies WHERE run_id='{legacy}'") == 'abandoned'
        assert not db.human("list_sessions", user, project_id=pid)["sessions"][0]["synced"]
        yield db, pid, user, conn, args


def test_old_clients_cannot_enable_slack_posting(upgraded):
    db, pid, user, _, args = upgraded
    with pytest.raises(CommandError, match="chat_app_denied"):
        db.human("set_sync", user, project_id=pid, session_id="old", synced=True)
    assert not db.gateway("thread", **args)["synced"]
    assert not db.gateway("thread", **args, reset_session=True, synced=True)["synced"]


def test_cold_start_fenced_host_receipt_and_asker(upgraded):
    db, pid, user, conn, args = upgraded
    for key in ("first", "second"):
        db.gateway("receive", platform="slack", connection_id=conn, message_key=key, via="message",
                   kind="question", external_chat_id="C123", external_thread_key=args["external_thread_key"],
                   asker_external_id="U1", asker_label="Mia", payload={"text": "hello"})
    first = db.gateway("claim_inbox")
    assert first["message_key"] == "first"
    assert db.gateway("claim_inbox", worker="other") is None
    lease = dict(kind="inbox", id=first["id"], fence=first["fence"], lease_seconds=90)
    db.gateway("renew_lease", **lease)
    assert db.sql(f"SELECT lease_expires_at > now() + interval '60 seconds' FROM chat_app_inbox WHERE id='{first['id']}'") == 't'
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("renew_lease", worker="other", **lease)
    thread = db.gateway("thread", **args)
    run = f"host-run-{uuid4()}"
    session, device, computer = map(str, (uuid4(), uuid4(), uuid4()))
    db.sql(f"""
        INSERT INTO host_devices(id,owner_user_id,public_key,display_name,platform)
          VALUES ('{device}','{user}',decode(repeat('ac',32),'hex'),'Computer','linux');
        INSERT INTO cloud_workbenches(id,user_id,project_id,name,target_ref,workbench_kind,host_device_id,
                                     state,last_activity_at)
          VALUES ('{computer}','{user}','{pid}','Computer','refs/heads/main','personal_agent','{device}',
                  'running',now()-interval '1 hour');
    """)
    submit = dict(id=first["id"], state="done", outcome="submitted", conversation_id=args["conversation_id"],
                  thread_id=thread["id"], request_id=str(uuid4()), agent_session_id=session,
                  run_id=run, reply={"run_id": run, "payload": {"host_run": {
                      "session_id": session, "device_id": device,
                  }}})
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("finish_inbox", fence=first["fence"] + 1, **submit)
    assert db.gateway("thread", **args)["agent_session_id"] is None
    result = db.gateway("finish_inbox", fence=first["fence"], **submit)
    assert result["reply"]["run_id"] == run == result["inbox"]["run_id"]
    assert db.gateway("thread", **args)["busy"]
    assert db.human("is_slack_session", user, project_id=pid, session_id=session) == {"slack": True}
    assert db.human("is_slack_session", user, project_id=pid, session_id="private") == {"slack": False}
    assert not db.human("list_sessions", user, project_id=pid, session_id="private")["sessions"]
    claimed = db.gateway("claim_reply")
    reply = claimed["reply"]
    assert reply["run_id"] == run == claimed["inbox"]["run_id"]
    assert db.gateway("reply_info", id=reply["id"])["run_id"] == run
    assert claimed["thread"]["agent_session_id"] == session
    delivery = dict(kind="reply", id=reply["id"], fence=reply["fence"], slack_run_id=run,
                    session_id=session, owner_user_id=user)
    db.gateway("renew_lease", **delivery)
    for invalid in (dict(session_id="private"), dict(slack_run_id="another"), dict(owner_user_id=str(uuid4()))):
        with pytest.raises(CommandError, match="chat_app_stale_fence"):
            db.gateway("renew_lease", **(delivery | invalid))
    db.sql(f"UPDATE chat_app_conversations SET enabled=false WHERE id='{args['conversation_id']}'")
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("renew_lease", **delivery)
    db.sql(f"UPDATE chat_app_conversations SET enabled=true WHERE id='{args['conversation_id']}'")
    index = db.human("list_sessions", user, project_id=pid)
    assert index["runs"] == [dict(run_id=run, session_id=session, platform="slack", asker_label="Mia", chat_name="#sales")]
    assert db.human("list", user, project_id=pid)["conversations"][0]["working"]
    db.gateway("save_reply", id=reply["id"], fence=reply["fence"], state="active")
    recent = f"SELECT last_activity_at > now()-interval '1 minute' FROM cloud_workbenches WHERE id='{computer}'"
    assert db.sql(recent) == 't'
    db.sql(f"UPDATE cloud_workbenches SET last_activity_at=now()-interval '1 hour' WHERE id='{computer}'")
    db.gateway("save_reply", id=reply["id"], fence=reply["fence"], state="done", release=True)
    assert db.sql(recent) == 'f'
    assert not db.gateway("thread", **args)["busy"]
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("renew_lease", kind="reply", id=reply["id"], fence=reply["fence"])
    rotated = db.gateway("thread", **args, reset_session=True)
    assert rotated["id"] != thread["id"] and not rotated["agent_session_id"]
    db.gateway("thread", **args, agent_session_id="next")
    historical = db.human("list_sessions", user, project_id=pid, session_id=session)
    assert historical["runs"] == index["runs"]
    assert not historical["sessions"][0]["active"]
    assert db.human("is_slack_session", user, project_id=pid, session_id=session) == {"slack": True}
    assert not db.human("list_sessions", user, project_id=pid, session_id="next")["runs"]
