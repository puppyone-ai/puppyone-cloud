"""Pure unit tests for bidirectional sync, speaker attribution, and thread control words."""

from datetime import UTC, datetime

from src.platform.chat_apps.dispatch import control_word, decide
from src.platform.chat_apps.ports import Pacing
from src.platform.chat_apps.relay import render
from src.platform.chat_apps.sync import (
    ade_attribution,
    is_ade_origin,
    prepend_attribution,
    should_forward,
)

NOW = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
PACING = Pacing(min_edit_seconds=1.0, max_text=4000)


def _event(text, **extra):
    return {
        "platform": "slack",
        "via": "message",
        "kind": "question",
        "message_key": "T1:C1:1700000000.000100",
        "external_chat_id": "C1",
        "external_thread_key": "1700000000.000100",
        "asker_external_id": "U1",
        "asker_label": "Alex",
        "state": "pending",
        "created_at": NOW.isoformat(),
        "payload": {"text": text, "chat_kind": "group", "trust": "member"},
        **extra,
    }


def _situation(**extra):
    return {
        "conversation": {
            "id": "conv-1",
            "project_id": "proj-1",
            "org_id": "org-1",
            "platform": "slack",
            "chat_kind": "group",
            "display_name": "#launch",
            "state": "active",
            "enabled": True,
            "who_can_ask": "owner",
            "owner_external_id": "U1",
            "daily_limit_units": 60,
        },
        "used_today_units": 0,
        "asked_last_hour": 0,
        "notified_last_hour": [],
        "thread": {
            "id": "th-1",
            "external_thread_key": "1700000000.000100",
            "agent_session_id": "sess-1",
            "synced": True,
            "muted": False,
            "busy": False,
            "waiting": 0,
            "last_activity_at": NOW.isoformat(),
        },
        **extra,
    }


def test_should_forward_respects_sync_flag_echo_and_timestamp():
    conv = {"state": "active", "enabled": True, "stopped_reason": None}
    thread = {
        "agent_session_id": "sess-1",
        "synced": True,
        "synced_at": "2026-12-08T12:00:00+00:00",
    }
    run = {
        "id": "run-ade-1",
        "session_id": "sess-1",
        "created_at": "2026-12-08T12:01:00+00:00",
    }
    assert should_forward(thread, conv, run) is True
    assert not should_forward(thread, {**conv, "platform": "slack"}, run)
    # Existing reply or inbox prevents echo.
    assert should_forward(thread, conv, run, existing_reply_run_ids={"run-ade-1"}) is False
    assert should_forward(thread, conv, run, existing_inbox_run_ids={"run-ade-1"}) is False
    # Unsynced thread never forwards.
    assert should_forward({**thread, "synced": False}, conv, run) is False
    # Historical run created before synced_at is never backfilled.
    old_run = {**run, "created_at": "2026-12-08T11:59:59+00:00"}
    assert should_forward(thread, conv, old_run) is False
    # Paused / stopped conversation does not forward.
    assert should_forward(thread, {**conv, "enabled": False}, run) is False
    assert should_forward(thread, {**conv, "stopped_reason": "owner_left"}, run) is False


def test_is_ade_origin_and_attribution_formatting():
    assert is_ade_origin({"run_id": "r1", "inbox_id": None, "payload": {"origin": "ade"}}) is True
    assert is_ade_origin({"run_id": "r1", "inbox_id": None, "payload": {}}) is True
    assert is_ade_origin({"run_id": "r1", "inbox_id": "in-1", "payload": {}}) is False
    assert is_ade_origin({"run_id": None, "inbox_id": None, "payload": {}}) is False

    assert (
        ade_attribution("Mia\n[admin]", "Update   pricing.md\nnow")
        == "Mia (admin) (in PuppyOne): Update pricing.md now"
    )
    assert ade_attribution(None, "") == "Someone (in PuppyOne)"
    long_prompt = "x" * 300
    header = ade_attribution("Alex", long_prompt)
    assert header.startswith("Alex (in PuppyOne): ")
    assert header.endswith("…")
    assert len(header) < 230
    assert prepend_attribution("Done.", "Alex (in PuppyOne): Hi") == "Alex (in PuppyOne): Hi\n\nDone."


def test_render_prepends_ade_attribution_and_skips_done_notice():
    run = {
        "state": "succeeded",
        "snapshot": {"text": "Updated pricing to $29."},
        "tools": [],
        "created_at": "2026-12-08T11:50:00+00:00",
        "updated_at": "2026-12-08T11:55:00+00:00",
    }
    rendered = render(
        run,
        reply_id="rep-1",
        owner="Alex",
        asker="",
        open_url="https://web.example/open/projects/p1?session=s1",
        pacing=PACING,
        now=NOW,
        attribution="Mia (in PuppyOne): Change price to 29",
    )
    assert rendered.finished is True
    assert rendered.done_notice is False
    assert rendered.message.text.startswith("Mia (in PuppyOne): Change price to 29\n\nUpdated pricing")

    active_run = {
        "state": "running",
        "snapshot": {},
        "tools": [{"name": "edit", "input": {"path": "/workspace/repo/pricing.md"}, "state": "executing"}],
        "created_at": NOW.isoformat(),
    }
    working = render(
        active_run,
        reply_id="rep-1",
        owner="Alex",
        asker="",
        open_url="https://web.example/open/projects/p1?session=s1",
        pacing=PACING,
        now=NOW,
        attribution="Mia (in PuppyOne): Change price to 29",
    )
    assert working.message.status is True
    assert "Mia (in PuppyOne): Change price to 29\n\nEditing pricing.md…" == working.message.text


def test_control_words_and_muted_thread_dispatch():
    assert control_word("!aside") == "aside"
    assert control_word("!ASIDE hey team what do you think?") == "aside"
    assert control_word("unsync") == "unsync"
    assert control_word("/unsync") == "unsync"
    assert control_word("mute") == "mute"
    assert control_word("unmute") == "unmute"
    assert control_word("please unsync later") is None

    assert decide(_event("!aside talking to Mia"), _situation(), NOW).action == "drop"
    assert decide(_event("!aside talking to Mia"), _situation(), NOW).outcome == "aside"

    assert decide(_event("unsync"), _situation(), NOW).action == "drop"
    unsync = decide(_event("unsync", platform="telegram"), _situation(), NOW)
    assert unsync.action == "unsync" and unsync.notice == "unsynced"

    mute = decide(_event("mute"), _situation(), NOW)
    assert mute.action == "mute" and mute.notice == "muted"

    muted_sit = _situation()
    muted_sit["thread"]["muted"] = True
    dropped = decide(_event("change the price"), muted_sit, NOW)
    assert dropped.action == "drop" and dropped.outcome == "muted"

    # unmute and unsync still work while muted.
    unmute = decide(_event("unmute"), muted_sit, NOW)
    assert unmute.action == "unmute" and unmute.notice == "unmuted"
    assert decide(_event("unsync"), muted_sit, NOW).action == "drop"

    # Unauthorized asker cannot unsync or mute.
    non_owner = _event("unsync", asker_external_id="U-other")
    assert decide(non_owner, _situation(), NOW).action == "notice"
    assert decide(non_owner, _situation(), NOW).outcome == "only_owner"
