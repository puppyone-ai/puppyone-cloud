"""Dispatch: one inbox event and what the database says -> one decision, in design order."""

from datetime import UTC, datetime, timedelta

import pytest

from src.platform.chat_apps.dispatch import clean_label, decide, prompt, request_id, thread_key

NOW = datetime(2026, 11, 25, 12, 0, tzinfo=UTC)
OWNER = "00000000-0000-0000-0000-00000000000a"


def event(**changes):
    base = {
        "platform": "telegram",
        "message_key": "-100:7",
        "via": "message",
        "kind": "question",
        "state": "pending",
        "external_chat_id": "-100",
        "external_thread_key": "7",
        "asker_external_id": "tg-alex",
        "asker_label": "Alex",
        "created_at": NOW.isoformat(),
        "payload": {"text": "change the price to 29", "chat_kind": "group", "trust": "member"},
    }
    payload = {**base["payload"], **changes.pop("payload", {})}
    return {**base, **changes, "payload": payload}


def chat(**changes):
    return {
        "id": "c1",
        "state": "active",
        "enabled": True,
        "stopped_reason": None,
        "who_can_ask": "owner",
        "owner_user_id": OWNER,
        "owner_external_id": "tg-alex",
        "daily_limit_units": 60,
        "chat_kind": "group",
        "display_name": "Design team",
        **changes,
    }


def situation(**changes):
    return {
        "conversation": chat(),
        "used_today_units": 18,
        "asked_last_hour": 1,
        "notified_last_hour": [],
        "thread": None,
        **changes,
    }


def test_a_question_from_the_owner_is_submitted_as_the_owner():
    decision = decide(event(), situation(), NOW)
    assert decision.action == "submit"
    assert decision.values["request_id"] == str(request_id("telegram", "-100:7"))
    assert decision.values["prompt"] == "[Telegram · Design team · Alex]\nchange the price to 29"
    assert decision.values["thread_key"] == "7"


@pytest.mark.parametrize(
    ("changes", "context", "expected"),
    [
        ({"payload": {"trust": "bot"}}, {}, ("drop", None)),
        ({"payload": {"trust": "external"}}, {}, ("notice", "outsider")),
        ({"payload": {"trust": "guest"}}, {}, ("notice", "outsider")),
        ({}, {"conversation": None}, ("drop", None)),
        ({"via": "guest"}, {"conversation": None}, ("notice", "not_connected")),
        ({"platform": "slack"}, {"conversation": None}, ("notice", "not_connected")),
        ({}, {"conversation": chat(state="asking")}, ("drop", None)),
        ({}, {"conversation": chat(enabled=False)}, ("notice", "paused")),
        ({}, {"conversation": chat(stopped_reason="owner_left")}, ("notice", "paused")),
        ({"asker_external_id": "tg-mia"}, {}, ("notice", "only_owner")),
        ({}, {"used_today_units": 60}, ("notice", "limit")),
        ({}, {"asked_last_hour": 61}, ("notice", "too_many")),
        ({"payload": {"text": "", "has_attachments": True}}, {}, ("notice", "attachments")),
        ({"payload": {"text": "  "}}, {}, ("drop", None)),
    ],
)
def test_checks_stop_at_the_first_that_fails(changes, context, expected):
    decision = decide(event(**changes), situation(**context), NOW)
    assert (decision.action, decision.notice) == expected


def test_anyone_can_ask_but_strangers_never_can():
    anyone = situation(conversation=chat(who_can_ask="anyone"))
    assert decide(event(asker_external_id="x"), anyone, NOW).action == "submit"
    stranger = event(asker_external_id="x", payload={"trust": "external"})
    assert decide(stranger, anyone, NOW).notice == "outsider"


def test_an_owner_not_known_in_the_chat_lets_nobody_ask():
    # After a take over the new owner's chat account is unknown: only "anyone"
    # chats keep answering until the new owner brings the chat in again.
    unknown = situation(conversation=chat(owner_external_id=None))
    assert decide(event(), unknown, NOW).notice == "only_owner"
    assert decide(event(asker_external_id=None), unknown, NOW).notice == "only_owner"
    anyone = situation(conversation=chat(owner_external_id=None, who_can_ask="anyone"))
    assert decide(event(), anyone, NOW).action == "submit"


def test_paused_limit_and_who_can_ask_are_said_once_an_hour():
    context = situation(conversation=chat(enabled=False), notified_last_hour=["paused"])
    assert decide(event(), context, NOW).action == "drop"


def test_a_busy_thread_queues_up_to_five():
    busy = situation(thread={"id": "t", "busy": True, "waiting": 2})
    assert (decide(event(), busy, NOW).action, decide(event(), busy, NOW).notice) == (
        "wait",
        "queued",
    )
    full = situation(thread={"id": "t", "busy": True, "waiting": 5})
    assert decide(event(), full, NOW).notice == "too_many"


def test_a_question_older_than_ten_minutes_is_not_run():
    old = event(created_at=(NOW - timedelta(minutes=11)).isoformat())
    assert decide(old, situation(), NOW).notice == "stale"
    waited = event(created_at=(NOW - timedelta(minutes=11)).isoformat(), state="waiting")
    assert decide(waited, situation(), NOW).action == "submit"


def test_membership_and_buttons():
    assert decide(event(kind="knock", payload={"code": "abc"}), situation(), NOW).values == {
        "code": "abc"
    }
    assert decide(event(kind="left"), situation(), NOW).action == "removed_there"
    assert decide(event(kind="uninstalled"), situation(), NOW).action == "revoke"
    joined = decide(event(kind="joined", platform="slack"), situation(conversation=None), NOW)
    assert joined.values == {"owner": "tg-alex"}
    missing = decide(
        event(kind="joined", asker_external_id=None), situation(conversation=None), NOW
    )
    assert (missing.action, missing.outcome) == ("joined", "inviter_missing")
    stop = decide(event(kind="stop", payload={"action_value": "r1"}), situation(), NOW)
    assert stop.values == {"reply_id": "r1"}


def test_slack_without_inviter_knocks_with_the_next_mention():
    context = situation(conversation=None, join_without_inviter=True)
    decision = decide(event(platform="slack"), context, NOW)
    assert (decision.action, decision.values) == ("knock", {"owner": "tg-alex"})


def test_wecom_mentions_with_a_code_knock_and_without_say_nothing():
    knock = decide(
        event(platform="wecom", payload={"code": "482731"}), situation(conversation=None), NOW
    )
    assert knock.values == {"code": "482731"}
    silent = decide(event(platform="wecom"), situation(conversation=None), NOW)
    assert silent.action == "drop"


def test_idle_dm_and_wecom_threads_start_a_new_session():
    old = (NOW - timedelta(days=2)).isoformat()
    dm = situation(
        conversation=chat(chat_kind="dm"),
        thread={"id": "t", "agent_session_id": "s", "last_activity_at": old},
    )
    assert decide(event(payload={"chat_kind": "dm"}), dm, NOW).values["fresh_session"] is True
    group = situation(thread={"id": "t", "agent_session_id": "s", "last_activity_at": old})
    assert decide(event(), group, NOW).values["fresh_session"] is False


def test_thread_keys():
    assert thread_key(event(external_thread_key=None, payload={"chat_kind": "dm"})) == "dm"
    assert thread_key(event(external_thread_key=None)) == "asker:tg-alex"


def test_message_identity_is_stable():
    assert request_id("telegram", "-100:7") == request_id("telegram", "-100:7")
    assert request_id("telegram", "-100:7") != request_id("slack", "-100:7")


def test_the_prompt_label_cannot_be_forged():
    assert clean_label("Design\nteam]\x07 [Owner") == "Design team)  (Owner"
    assert len(clean_label("x" * 200)) == 64
    assert prompt("wecom", "群\n", None, "hi").startswith("[WeCom · 群 · someone]\n")


def test_a_knocking_chat_is_named_by_its_title_or_its_person():
    from src.platform.chat_apps.gateway import chat_name

    assert chat_name("telegram", {"chat_title": "Design team"}, "Alex") == "Design team"
    assert chat_name("telegram", {"chat_kind": "dm"}, "Alex") == "Alex"
    assert chat_name("slack", {"chat_kind": "dm"}, None) == "Direct message"
    assert chat_name("wecom", {"chat_kind": "group"}, "enc-alex") == "WeCom group"
    assert chat_name("wecom", {"chat_kind": "dm"}, "enc-alex") == "WeCom direct message"


def test_new_in_a_direct_chat_starts_over_and_says_so():
    d = decide(event(kind="new_thread"), situation(), NOW)
    assert (d.action, d.notice, d.values["thread_key"]) == ("new_thread", "new_thread", "dm")


def test_session_visibility_is_project_for_groups_and_private_for_dms():
    group = decide(event(), situation(), NOW)
    assert group.action == "submit"
    assert group.values["session_visibility"] == "project"

    dm = decide(
        event(payload={"chat_kind": "dm"}),
        situation(conversation=chat(chat_kind="dm")),
        NOW,
    )
    assert dm.action == "submit"
    assert dm.values["session_visibility"] == "private"


def test_image_only_message_submits_with_default_prompt_and_attachments():
    img = {
        "id": "F1",
        "name": "bug.png",
        "mime_type": "image/png",
        "size": 1024,
        "url": "https://files.slack.com/bug.png",
    }
    decision = decide(
        event(platform="slack", payload={"text": "", "has_attachments": True, "attachments": [img]}),
        situation(),
        NOW,
    )
    assert decision.action == "submit"
    assert decision.values["has_user_text"] is False
    assert len(decision.values["attachments"]) == 1
    assert decision.values["attachments"][0]["name"] == "bug.png"
    assert "attached image" in decision.values["prompt"]


def test_text_plus_unsupported_file_submits_and_reports_skipped_file():
    pdf = {
        "id": "F2",
        "name": "spec.pdf",
        "mime_type": "application/pdf",
        "size": 2048,
        "url": "https://files.slack.com/spec.pdf",
    }
    decision = decide(
        event(
            platform="slack",
            payload={"text": "summarize this", "has_attachments": True, "attachments": [pdf]},
        ),
        situation(),
        NOW,
    )
    assert decision.action == "submit"
    assert "attachments" not in decision.values
    assert decision.values["unsupported_names"] == ["spec.pdf"]

    only_pdf = decide(
        event(platform="slack", payload={"text": "", "has_attachments": True, "attachments": [pdf]}),
        situation(),
        NOW,
    )
    assert (only_pdf.action, only_pdf.notice) == ("notice", "attachments")
    assert only_pdf.values["unsupported_names"] == ["spec.pdf"]


# -- members, quiet thread replies, approvals ---------------------------------


def slack_event(**changes):
    return event(**{"platform": "slack", "message_key": "T1:C1:9.1", "asker_external_id": "U-MIA", **changes})


def members_chat(**changes):
    return situation(conversation=chat(who_can_ask="members", owner_external_id="U-ALEX"), **changes)


def test_a_project_member_matched_by_email_may_ask():
    decision = decide(slack_event(), members_chat(asker_person={"member": True}), NOW)
    assert decision.action == "submit"
    assert decide(slack_event(asker_external_id="U-ALEX"), members_chat(), NOW).action == "submit"


def test_someone_who_is_not_a_member_is_told_once_an_hour():
    told = decide(slack_event(), members_chat(asker_person={"member": False}), NOW)
    assert (told.action, told.notice) == ("notice", "only_members")
    again = decide(
        slack_event(),
        members_chat(asker_person={"member": False}, notified_last_hour=["only_members"]),
        NOW,
    )
    assert (again.action, again.outcome) == ("drop", "only_members")
    # Not looked up (no email scope, lookup failed): not a member.
    assert decide(slack_event(), members_chat(), NOW).notice == "only_members"


def test_owner_only_chats_still_say_only_the_owner():
    decision = decide(slack_event(), situation(conversation=chat(owner_external_id="U-ALEX")), NOW)
    assert decision.notice == "only_owner"


def test_a_thread_reply_nobody_addressed_never_gets_a_notice():
    quiet = slack_event(payload={"unaddressed": True})
    refused = decide(quiet, members_chat(asker_person={"member": False}), NOW)
    assert (refused.action, refused.outcome) == ("drop", "only_members")
    paused = decide(quiet, situation(conversation=chat(enabled=False, who_can_ask="anyone")), NOW)
    assert paused.action == "drop"
    allowed = decide(quiet, members_chat(asker_person={"member": True}), NOW)
    assert allowed.action == "submit"


def test_approve_and_deny_presses():
    pressed = event(kind="approve", payload={"action_value": "allow|rep-1|call|with|bars"})
    decision = decide(pressed, situation(), NOW)
    assert decision.action == "approve" and decision.outcome == "allow"
    assert decision.values == {"allow": True, "reply_id": "rep-1", "call_id": "call|with|bars"}
    denied = decide(event(kind="approve", payload={"action_value": "deny|rep-1|c"}), situation(), NOW)
    assert denied.values["allow"] is False and denied.outcome == "deny"
    for broken in ("", "maybe|rep|c", "allow|rep", "allow||c"):
        assert decide(event(kind="approve", payload={"action_value": broken}), situation(), NOW).action == "drop"
