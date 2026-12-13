"""The two chat app command functions on real PostgreSQL with every migration.

Intake deduplicates by platform message identity; leases and fences decide who
may write; a chat is connected to one project; only managers change chats; and
only the person who brought a chat in with its code is recorded as its owner there.
"""

import pytest

from tests.platform.chat_apps.native.support import CommandError, code, member, project


def knock_telegram(db, project_id, user, chat="-100", n=1, name="Design team"):
    link = db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="telegram",
        purpose="knock",
        code_hash=code(n),
    )
    result = db.gateway(
        "knock",
        platform="telegram",
        code_hash=code(n),
        external_chat_id=chat,
        chat_kind="group",
        display_name=name,
        owner_external_id="tg-alex",
    )
    return link, result


def allowed_chat(db, n=1, chat="-100"):
    project_id, user, org = project(db)
    _, result = knock_telegram(db, project_id, user, chat=chat, n=n)
    db.human(
        "decide",
        user,
        project_id=project_id,
        conversation_id=result["conversation_id"],
        decision="allow",
    )
    return project_id, user, org, result["conversation_id"]


def receive(db, key, chat="-100", **extra):
    values = dict(
        platform="telegram",
        message_key=key,
        via="message",
        kind="question",
        external_chat_id=chat,
        asker_external_id="tg-alex",
        asker_label="Alex",
        payload={"text": "hi"},
    )
    return db.gateway("receive", **{**values, **extra})


def drain_inbox(db):
    while (row := db.gateway("claim_inbox", worker="drain")) is not None:
        db.gateway(
            "finish_inbox",
            worker="drain",
            id=row["id"],
            fence=row["fence"],
            state="done",
            outcome="test",
        )


def test_the_same_platform_message_is_stored_once(db):
    first = receive(db, "-100:7")
    again = receive(db, "-100:7", via="guest")
    assert first["duplicate"] is False and again["duplicate"] is True
    assert db.sql("SELECT count(*) FROM chat_app_inbox WHERE message_key='-100:7'") == "1"


def test_knock_then_allow_activates_the_chat_and_says_hello(db):
    project_id, user, _ = project(db)
    link, result = knock_telegram(db, project_id, user, n=11, chat="-111")
    assert link["state"] == "waiting" and result["knocked"] is True
    status = db.human("link_status", user, project_id=project_id, link_id=link["id"])
    assert status["state"] == "knocked"
    assert status["conversation"]["display_name"] == "Design team"
    assert status["conversation"]["state"] == "asking"
    chat = db.human(
        "decide",
        user,
        project_id=project_id,
        conversation_id=result["conversation_id"],
        decision="allow",
    )
    assert chat["state"] == "active" and chat["who_can_ask"] == "owner"
    assert chat["daily_limit_units"] == 60 and chat["owner_name"] == "Alex"
    assert chat["no_hours"] is False and chat["used_today_units"] == 0
    assert (
        db.sql(f"SELECT notice_code FROM chat_app_replies WHERE conversation_id='{chat['id']}'")
        == "welcome"
    )


def test_a_used_or_wrong_code_does_not_knock(db):
    project_id, user, _ = project(db)
    knock_telegram(db, project_id, user, n=21, chat="-121")
    again = db.gateway(
        "knock",
        platform="telegram",
        code_hash=code(21),
        external_chat_id="-122",
        chat_kind="group",
        display_name="Other",
        owner_external_id="x",
    )
    wrong = db.gateway(
        "knock",
        platform="telegram",
        code_hash=code(22),
        external_chat_id="-123",
        chat_kind="group",
        display_name="Other",
        owner_external_id="x",
    )
    assert again == {"knocked": False} and wrong == {"knocked": False}


def test_one_chat_is_connected_to_one_project(db):
    allowed_chat(db, n=31, chat="-131")
    other, user, _ = project(db)
    _, result = knock_telegram(db, other, user, n=32, chat="-131")
    assert result == {"knocked": False, "reason": "already_connected"}


def test_people_without_agent_manage_cannot_change_chats(db):
    project_id, user, org, chat = allowed_chat(db, n=41, chat="-141")
    editor = member(db, project_id, org, "editor")
    listed = db.human("list", editor, project_id=project_id)
    assert listed["can_manage"] is False and listed["connections"] == []
    assert [c["id"] for c in listed["conversations"]] == [chat]
    for action, payload in [
        ("update", {"conversation_id": chat, "enabled": False}),
        ("remove", {"conversation_id": chat}),
        ("start_link", {"platform": "telegram", "purpose": "knock", "code_hash": code(42)}),
    ]:
        with pytest.raises(CommandError, match="chat_app_denied"):
            db.human(action, editor, project_id=project_id, **payload)
    outsider, _, _ = project(db)
    with pytest.raises(CommandError, match="chat_app_denied"):
        db.human("list", user, project_id=outsider)


def test_settings_change_and_are_validated(db):
    project_id, user, _, chat = allowed_chat(db, n=51, chat="-151")
    changed = db.human(
        "update",
        user,
        project_id=project_id,
        conversation_id=chat,
        who_can_ask="anyone",
        daily_limit_units=None,
        display_name="  Launch  ",
    )
    assert changed["who_can_ask"] == "anyone" and changed["daily_limit_units"] is None
    assert changed["display_name"] == "Launch"
    for bad in [
        {"who_can_ask": "everyone"},
        {"who_can_ask": "project"},
        {"display_name": "x" * 65},
        {"daily_limit_units": 0},
        {},
    ]:
        with pytest.raises(CommandError, match="chat_app_invalid_request"):
            db.human("update", user, project_id=project_id, conversation_id=chat, **bad)


def test_questions_in_one_thread_are_claimed_in_order(db):
    drain_inbox(db)
    _, _, _, chat = allowed_chat(db, n=61, chat="-161")
    thread = db.gateway("thread", conversation_id=chat, external_thread_key="t1")
    receive(db, "-161:1", chat="-161")
    first = db.gateway("claim_inbox")
    db.gateway(
        "finish_inbox",
        id=first["id"],
        fence=first["fence"],
        state="done",
        outcome="submitted",
        conversation_id=chat,
        thread_id=thread["id"],
        reply={"run_id": "00000000-0000-0000-0000-0000000000a1"},
    )
    receive(db, "-161:2", chat="-161")
    receive(db, "-161:3", chat="-161")
    second = db.gateway("claim_inbox")
    assert second["message_key"] == "-161:2"
    db.gateway(
        "finish_inbox",
        id=second["id"],
        fence=second["fence"],
        state="waiting",
        outcome="queued",
        conversation_id=chat,
        thread_id=thread["id"],
        reply={"notice_code": "queued"},
    )
    third = db.gateway("claim_inbox")
    db.gateway(
        "finish_inbox",
        id=third["id"],
        fence=third["fence"],
        state="waiting",
        outcome="queued",
        conversation_id=chat,
        thread_id=thread["id"],
        reply={"notice_code": "queued"},
    )
    # The thread is busy: neither waiting question can be claimed.
    assert db.gateway("claim_inbox") is None
    db.sql(
        f"UPDATE chat_app_replies SET state='done' WHERE thread_id='{thread['id']}' "
        "AND run_id IS NOT NULL"
    )
    assert db.gateway("claim_inbox")["message_key"] == "-161:2"


def test_an_expired_lease_is_claimed_again_and_the_old_fence_is_refused(db):
    drain_inbox(db)
    allowed_chat(db, n=71, chat="-171")
    receive(db, "-171:1", chat="-171")
    held = db.gateway("claim_inbox", worker="gateway-a", lease_seconds=30)
    assert db.gateway("claim_inbox", worker="gateway-b") is None
    db.sql(
        f"UPDATE chat_app_inbox SET lease_expires_at=now()-interval '1 second' WHERE id='{held['id']}'"
    )
    taken = db.gateway("claim_inbox", worker="gateway-b")
    assert taken["id"] == held["id"] and taken["fence"] == held["fence"] + 1
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway(
            "finish_inbox",
            worker="gateway-a",
            id=held["id"],
            fence=held["fence"],
            state="done",
            outcome="late",
        )
    db.gateway(
        "finish_inbox",
        worker="gateway-b",
        id=taken["id"],
        fence=taken["fence"],
        state="done",
        outcome="ok",
    )


def test_one_wecom_bot_has_one_connection_holder(db):
    project_id, user, _ = project(db)
    db.human(
        "connect",
        user,
        project_id=project_id,
        platform="wecom",
        external_id="bot-1",
        secret="ciphertext-placeholder",
    )
    other, other_user, _ = project(db)
    with pytest.raises(CommandError, match="chat_app_connection_taken"):
        db.human(
            "connect",
            other_user,
            project_id=other,
            platform="wecom",
            external_id="bot-1",
            secret="ciphertext-placeholder",
        )
    held = None
    while (claimed := db.gateway("claim_connection", worker="gateway-a")) is not None:
        if claimed["external_id"] == "bot-1":
            held = claimed
    assert held is not None
    assert db.gateway("claim_connection", worker="gateway-b") is None
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("heartbeat", worker="gateway-b", id=held["id"], fence=held["fence"])
    db.gateway(
        "mark_connection",
        worker="gateway-a",
        id=held["id"],
        fence=held["fence"],
        status="displaced",
    )
    listed = db.human("list", user, project_id=project_id)
    assert [x["status"] for x in listed["connections"]] == ["displaced"]
    assert "secret" not in listed["connections"][0]


def test_wecom_knocks_only_with_the_code_for_that_bot(db):
    project_id, user, _ = project(db)
    bot = db.human(
        "connect",
        user,
        project_id=project_id,
        platform="wecom",
        external_id="bot-81",
        secret="ciphertext-placeholder",
    )
    db.sql(f"UPDATE chat_app_connections SET status='active' WHERE id='{bot['id']}'")
    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="wecom",
        purpose="knock",
        connection_id=bot["id"],
        code_hash=code(81),
    )
    missing = db.gateway(
        "knock",
        platform="wecom",
        connection_id=bot["id"],
        code_hash=code(82),
        external_chat_id="g1",
        chat_kind="group",
        display_name="WeCom group",
    )
    assert missing == {"knocked": False}
    ok = db.gateway(
        "knock",
        platform="wecom",
        connection_id=bot["id"],
        code_hash=code(81),
        external_chat_id="g1",
        chat_kind="group",
        display_name="WeCom group",
        knock_hint="482731",
        owner_external_id="enc-alex",
    )
    assert ok["knocked"] is True


def test_the_owner_leaving_stops_the_chat_until_someone_takes_over(db):
    project_id, creator, org = project(db)
    owner = member(db, project_id, org, "admin")
    _, result = knock_telegram(db, project_id, owner, n=91, chat="-191")
    chat = result["conversation_id"]
    db.human("decide", owner, project_id=project_id, conversation_id=chat, decision="allow")
    db.sql(f"UPDATE project_members SET role='viewer' WHERE user_id='{owner}'")
    context = db.gateway(
        "context", platform="telegram", external_chat_id="-191", asker_external_id="tg-alex"
    )
    assert context["conversation"]["stopped_reason"] == "owner_left"
    with pytest.raises(CommandError, match="chat_app_conflict"):
        db.human("update", creator, project_id=project_id, conversation_id=chat, enabled=False)
    taken = db.human("take_over", creator, project_id=project_id, conversation_id=chat)
    assert taken["owner_user_id"] == creator and taken["stopped_reason"] is None


def test_removing_a_chat_says_goodbye_and_names_runs_to_stop(db):
    project_id, user, _, chat = allowed_chat(db, n=101, chat="-201")
    run = "00000000-0000-0000-0000-0000000000b1"
    db.sql(
        f"INSERT INTO chat_app_replies(conversation_id,run_id,state) VALUES ('{chat}','{run}','active')"
    )
    removed = db.human("remove", user, project_id=project_id, conversation_id=chat)
    assert removed["state"] == "removed" and removed["stop_runs"] == [run]
    assert (
        db.sql(
            f"SELECT count(*) FROM chat_app_replies WHERE conversation_id='{chat}' AND notice_code='removed'"
        )
        == "1"
    )
    # The chat can be added again, even to another project.
    other, other_user, _ = project(db)
    _, again = knock_telegram(db, other, other_user, n=102, chat="-201")
    assert again["knocked"] is True


def test_slack_install_and_uninstall(db):
    project_id, user, _ = project(db)
    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=code(111),
    )
    installed = db.gateway(
        "install_slack",
        code_hash=code(111),
        external_id="T1",
        display_name="Acme",
        secret="ciphertext-placeholder",
        installer_external_id="U-alex",
    )
    listed = db.human("list", user, project_id=project_id)
    assert listed["connections"][0]["linked_me"] is True
    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="slack",
        purpose="slack_wait",
        connection_id=installed["id"],
        code_hash=code(112),
    )
    knocked = db.gateway(
        "knock",
        platform="slack",
        connection_id=installed["id"],
        external_chat_id="C1",
        chat_kind="group",
        display_name="#launch",
        owner_external_id="U-alex",
    )
    db.human(
        "decide",
        user,
        project_id=project_id,
        conversation_id=knocked["conversation_id"],
        decision="allow",
    )
    db.gateway("revoke_connection", platform="slack", external_id="T1")
    chat = db.human("list", user, project_id=project_id)["conversations"][0]
    assert chat["stopped_reason"] == "removed_there"


def test_slack_install_records_and_refreshes_granted_scopes(db):
    project_id, user, _ = project(db)
    # 1. Legacy install without files:read / files:write.
    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=code(901),
    )
    installed = db.gateway(
        "install_slack",
        code_hash=code(901),
        external_id="T-SCOPES",
        display_name="Scope Corp",
        secret="ciphertext-v1",
        installer_external_id="U-alex",
        scopes=["app_mentions:read", "chat:write"],
    )
    assert installed["granted_scopes"] == ["app_mentions:read", "chat:write"]

    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="slack",
        purpose="slack_wait",
        connection_id=installed["id"],
        code_hash=code(902),
    )
    knocked = db.gateway(
        "knock",
        platform="slack",
        connection_id=installed["id"],
        external_chat_id="C-SCOPES",
        chat_kind="group",
        display_name="#media",
        owner_external_id="U-alex",
    )
    db.human(
        "decide",
        user,
        project_id=project_id,
        conversation_id=knocked["conversation_id"],
        decision="allow",
    )
    listed = db.human("list", user, project_id=project_id)
    assert "files:read" not in listed["connections"][0]["granted_scopes"]
    assert "files:read" not in listed["conversations"][0]["granted_scopes"]

    # 2. Reconnect with full media scopes updates in place and keeps the channel active.
    db.human(
        "start_link",
        user,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=code(903),
    )
    reinstalled = db.gateway(
        "install_slack",
        code_hash=code(903),
        external_id="T-SCOPES",
        display_name="Scope Corp",
        secret="ciphertext-v2",
        installer_external_id="U-alex",
        scopes=["app_mentions:read", "chat:write", "files:read", "files:write"],
    )
    assert reinstalled["id"] == installed["id"]
    assert "files:read" in reinstalled["granted_scopes"]

    refreshed = db.human("list", user, project_id=project_id)
    assert refreshed["connections"][0]["granted_scopes"] == [
        "app_mentions:read",
        "chat:write",
        "files:read",
        "files:write",
    ]
    assert refreshed["conversations"][0]["granted_scopes"] == [
        "app_mentions:read",
        "chat:write",
        "files:read",
        "files:write",
    ]
    assert refreshed["conversations"][0]["state"] == "active"

    # 3. Revoking clears granted_scopes and hides the revoked connection from list.
    db.gateway("revoke_connection", platform="slack", external_id="T-SCOPES")
    revoked = db.human("list", user, project_id=project_id)
    assert revoked["connections"] == []
    assert revoked["conversations"][0]["granted_scopes"] == []
    assert db.sql("SELECT secret IS NULL FROM chat_app_connections WHERE external_id='T1'") == "t"


def test_a_denied_knock_leaves_nothing_behind_for_the_knocker(db):
    # The manager's own chat: only the owner may ask.
    project_id, user, _, _ = allowed_chat(db, n=121, chat="-221")
    # Someone else used a second code (a forwarded link); the manager says no.
    _, other = knock_telegram(db, project_id, user, chat="dm-mallory", n=122)
    db.human(
        "decide",
        user,
        project_id=project_id,
        conversation_id=other["conversation_id"],
        decision="deny",
    )
    context = db.gateway(
        "context",
        platform="telegram",
        external_chat_id="-221",
        asker_external_id="tg-mallory",
        external_thread_key="t1",
    )
    assert context["conversation"]["owner_external_id"] == "tg-alex"
    assert "asker_user_id" not in context
    assert db.sql("SELECT count(*) FROM pg_class WHERE relname = 'chat_app_identities'") == "0"


def test_take_over_forgets_the_old_owners_chat_account(db):
    project_id, creator, org = project(db)
    owner = member(db, project_id, org, "admin")
    _, result = knock_telegram(db, project_id, owner, n=125, chat="-225")
    chat = result["conversation_id"]
    db.human("decide", owner, project_id=project_id, conversation_id=chat, decision="allow")
    db.sql(f"UPDATE project_members SET role='viewer' WHERE user_id='{owner}'")
    listed = db.human("list", creator, project_id=project_id)
    assert listed["conversations"][0]["stopped_reason"] == "owner_left"
    taken = db.human("take_over", creator, project_id=project_id, conversation_id=chat)
    assert taken["owner_user_id"] == creator and taken["owner_known"] is False
    context = db.gateway("context", platform="telegram", external_chat_id="-225")
    assert context["conversation"]["owner_external_id"] is None


def test_retention_keeps_recent_rows_and_drops_old_ones(db):
    drain_inbox(db)
    project_id, user, _, chat = allowed_chat(db, n=141, chat="-241")
    for key in ("-241:old", "-241:new"):
        receive(db, key, chat="-241")
    drain_inbox(db)
    db.sql(
        "UPDATE chat_app_inbox SET finished_at = now() - interval '31 days' "
        "WHERE message_key = '-241:old'"
    )
    db.sql(
        "UPDATE chat_app_link_codes SET expires_at = now() - interval '2 days' "
        f"WHERE project_id = '{project_id}'"
    )
    db.gateway("scrub")
    keys = db.sql(
        "SELECT string_agg(message_key, ',' ORDER BY message_key) FROM chat_app_inbox "
        "WHERE external_chat_id = '-241'"
    )
    assert keys == "-241:new"
    assert (
        db.sql(f"SELECT count(*) FROM chat_app_link_codes WHERE project_id='{project_id}'") == "0"
    )
    # The chat itself stays and still lists.
    assert db.human("list", user, project_id=project_id)["conversations"][0]["id"] == chat


def test_clients_have_no_direct_access(db):
    grants = db.sql(
        "SELECT count(*) FROM information_schema.role_table_grants "
        "WHERE table_name LIKE 'chat_app_%' AND grantee IN ('anon','authenticated')"
    )
    assert grants == "0"
    assert (
        db.sql(
            "SELECT bool_and(relrowsecurity) FROM pg_class WHERE relname LIKE 'chat_app_%' AND relkind='r'"
        )
        == "t"
    )


def test_a_slack_invite_knocks_only_for_the_installer(db):
    project_id, alex, org = project(db)
    mia = member(db, project_id, org, "admin")
    db.human(
        "start_link",
        alex,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=code(931),
    )
    installed = db.gateway(
        "install_slack",
        code_hash=code(931),
        external_id="T2",
        display_name="Acme",
        secret="ciphertext-placeholder",
        installer_external_id="U-alex2",
    )

    def invite(by, channel):
        return db.gateway(
            "knock",
            platform="slack",
            connection_id=installed["id"],
            external_chat_id=channel,
            chat_kind="group",
            display_name="#" + channel,
            owner_external_id=by,
        )

    # Alex installed it but is not waiting in PuppyOne.
    assert invite("U-alex2", "C2") == {"knocked": False, "reason": "no_wait"}
    db.human(
        "start_link",
        alex,
        project_id=project_id,
        platform="slack",
        purpose="slack_wait",
        connection_id=installed["id"],
        code_hash=code(932),
    )
    # Someone else's invite during Alex's wait is not matched to it.
    assert invite("U-mia2", "C3") == {"knocked": False, "reason": "not_installer"}
    # Mia did not install it, so she cannot wait in it: she installs it again.
    assert db.human("list", mia, project_id=project_id)["connections"][0]["linked_me"] is False
    with pytest.raises(CommandError, match="chat_app_connection_not_ready"):
        db.human(
            "start_link",
            mia,
            project_id=project_id,
            platform="slack",
            purpose="slack_wait",
            connection_id=installed["id"],
            code_hash=code(933),
        )
    assert invite("U-alex2", "C3")["knocked"] is True
    db.human(
        "start_link",
        mia,
        project_id=project_id,
        platform="slack",
        purpose="slack_install",
        code_hash=code(934),
    )
    db.gateway(
        "install_slack",
        code_hash=code(934),
        external_id="T2",
        display_name="Acme",
        secret="ciphertext-placeholder",
        installer_external_id="U-mia2",
    )
    assert db.human("list", mia, project_id=project_id)["connections"][0]["linked_me"] is True
    db.human(
        "start_link",
        mia,
        project_id=project_id,
        platform="slack",
        purpose="slack_wait",
        connection_id=installed["id"],
        code_hash=code(935),
    )
    assert invite("U-mia2", "C4")["knocked"] is True


def test_a_wecom_bot_that_failed_elsewhere_can_be_connected_here(db):
    first, first_user, _ = project(db)
    db.human(
        "connect",
        first_user,
        project_id=first,
        platform="wecom",
        external_id="bot-moved",
        secret="wrong",
    )
    held = None
    while (claimed := db.gateway("claim_connection", worker="g")) is not None:
        if claimed["external_id"] == "bot-moved":
            held = claimed
    second, second_user, _ = project(db)
    # While the first space is still checking it (or using it), it stays there.
    with pytest.raises(CommandError, match="chat_app_connection_taken"):
        db.human(
            "connect",
            second_user,
            project_id=second,
            platform="wecom",
            external_id="bot-moved",
            secret="right",
        )
    db.gateway("mark_connection", worker="g", id=held["id"], fence=held["fence"], status="failed")
    moved = db.human(
        "connect",
        second_user,
        project_id=second,
        platform="wecom",
        external_id="bot-moved",
        secret="right",
    )
    assert moved["status"] == "pending" and moved["linked_me"] is True
    assert db.human("list", first_user, project_id=first)["connections"] == []
    # The old holder's lease is gone with its fence.
    with pytest.raises(CommandError, match="chat_app_stale_fence"):
        db.gateway("heartbeat", worker="g", id=held["id"], fence=held["fence"])


def test_slack_install_failures_are_recorded_and_close_the_link(db):
    first_project, first_user, first_org = project(db)
    second_project, second_user, _ = project(db)

    # First team connects workspace T-TAKEN.
    db.human(
        "start_link",
        first_user,
        project_id=first_project,
        platform="slack",
        purpose="slack_install",
        code_hash=code(960),
    )
    existing = db.gateway(
        "install_slack",
        code_hash=code(960),
        external_id="T-TAKEN",
        display_name="Acme",
        secret="first-team-secret",
        installer_external_id="U-first",
    )

    # 1. Taken: install_slack commits failure='taken' instead of rolling back,
    # leaves the first team's connection intact, and link_status reports failed.
    taken_link = db.human(
        "start_link",
        second_user,
        project_id=second_project,
        platform="slack",
        purpose="slack_install",
        code_hash=code(961),
    )
    taken_result = db.gateway(
        "install_slack",
        code_hash=code(961),
        external_id="T-TAKEN",
        display_name="Acme",
        secret="second-team-secret",
        installer_external_id="U-second",
    )
    assert taken_result == {"failed": "taken", "team": "Acme"}
    status = db.human(
        "link_status", second_user, project_id=second_project, link_id=taken_link["id"]
    )
    assert status["state"] == "failed"
    assert status["failure"] == "taken"
    assert status["failure_team"] == "Acme"
    conn = db.gateway("connection", platform="slack", external_id="T-TAKEN", with_secret=True)
    assert conn["id"] == existing["id"]
    assert conn["org_id"] == first_org
    assert conn["secret"] == "first-team-secret"

    # Reusing the same failed link for a fresh workspace is refused as expired;
    # the link stays failed and no connection is created.
    with pytest.raises(CommandError, match="chat_app_link_expired"):
        db.gateway(
            "install_slack",
            code_hash=code(961),
            external_id="T-FRESH-REJECTED",
            display_name="Fresh",
            secret="unused",
            installer_external_id="U-second",
        )
    assert db.gateway("connection", platform="slack", external_id="T-FRESH-REJECTED") is None
    still_failed = db.human(
        "link_status", second_user, project_id=second_project, link_id=taken_link["id"]
    )
    assert still_failed["state"] == "failed" and still_failed["failure"] == "taken"

    # 2. Cancelled, slack_error, and expired recorded via slack_install_failed.
    for offset, reason in ((962, "cancelled"), (963, "slack_error"), (964, "expired")):
        link = db.human(
            "start_link",
            second_user,
            project_id=second_project,
            platform="slack",
            purpose="slack_install",
            code_hash=code(offset),
        )
        recorded = db.gateway("slack_install_failed", code_hash=code(offset), failure=reason)
        assert recorded["recorded"] is True and recorded["failure"] == reason
        # Repeat calls are idempotent and never overwrite the recorded reason.
        again = db.gateway("slack_install_failed", code_hash=code(offset), failure="taken")
        assert again["recorded"] is False and again["failure"] == reason
        checked = db.human(
            "link_status", second_user, project_id=second_project, link_id=link["id"]
        )
        assert checked["state"] == "failed" and checked["failure"] == reason

    # Starting a new link never flips an earlier failed link from failed to done,
    # and the new link succeeds cleanly.
    retry_link = db.human(
        "start_link",
        second_user,
        project_id=second_project,
        platform="slack",
        purpose="slack_install",
        code_hash=code(965),
    )
    assert (
        db.human("link_status", second_user, project_id=second_project, link_id=taken_link["id"])[
            "state"
        ]
        == "failed"
    )
    ok = db.gateway(
        "install_slack",
        code_hash=code(965),
        external_id="T-FRESH-OK",
        display_name="Second Team Slack",
        secret="second-ok-secret",
        installer_external_id="U-second",
    )
    assert ok["display_name"] == "Second Team Slack"
    done_status = db.human(
        "link_status", second_user, project_id=second_project, link_id=retry_link["id"]
    )
    assert done_status["state"] == "done" and done_status["failure"] is None
    # A late failure callback on an already-done link is ignored.
    late = db.gateway("slack_install_failed", code_hash=code(965), failure="cancelled")
    assert late["recorded"] is False
    assert (
        db.human("link_status", second_user, project_id=second_project, link_id=retry_link["id"])[
            "state"
        ]
        == "done"
    )
