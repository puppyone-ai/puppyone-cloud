from __future__ import annotations

import hashlib
import hmac
import json
from urllib.parse import parse_qs, urlencode, urlparse

import pytest

from src.platform.chat_apps.platforms import build_platforms
from src.platform.chat_apps.platforms.slack import SlackPlatform
from src.platform.chat_apps.ports import (
    AttachmentRef,
    Message,
    MessageGone,
    NotVerified,
    PlatformError,
    RateLimited,
    Sent,
    Step,
    Target,
)

from .platform_support import Calls, FakeClock

SIGNING = "8f742231b10e8888abcd99yyyzzz85a5"
NOW = 1_531_420_618.0
TEAM, BOT = "T111", "UBOT"


def make(calls: Calls | None = None, clock: FakeClock | None = None) -> SlackPlatform:
    return SlackPlatform(
        "cid",
        "csecret",
        SIGNING,
        "https://api.puppyone.test",
        "https://slack.test/api",
        "https://slack.test/oauth/v2/authorize",
        transport=(calls or Calls()).transport,
        clock=clock or FakeClock(NOW),
    )


def sign(body: bytes, stamp: str = str(int(NOW)), secret: str = SIGNING) -> dict[str, str]:
    digest = hmac.new(secret.encode(), b"v0:" + stamp.encode() + b":" + body, hashlib.sha256)
    return {
        "X-Slack-Request-Timestamp": stamp,
        "X-Slack-Signature": "v0=" + digest.hexdigest(),
    }


def envelope(event: dict, **extra) -> bytes:
    return json.dumps(
        {
            "token": "x",
            "team_id": TEAM,
            "api_app_id": "A1",
            "type": "event_callback",
            "event_id": "Ev123",
            "event_time": 1700000000,
            "authorizations": [{"team_id": TEAM, "user_id": BOT, "is_bot": True}],
            "event": event,
            **extra,
        }
    ).encode()


def parse(event: dict, **extra):
    return make().parse({}, envelope(event, **extra))


# -- verify / handshake -----------------------------------------------------


def test_verify_accepts_a_signed_request():
    body = b'{"type":"event_callback"}'
    make().verify(sign(body), body)
    make().verify({k.lower(): v for k, v in sign(body).items()}, body)


def test_verify_rejects_a_flipped_body_byte_and_a_flipped_signature_byte():
    body = b'{"type":"event_callback"}'
    headers = sign(body)
    with pytest.raises(NotVerified):
        make().verify(headers, b'{"type":"event_callbacK"}')
    headers["X-Slack-Signature"] = headers["X-Slack-Signature"][:-1] + (
        "0" if headers["X-Slack-Signature"][-1] != "0" else "1"
    )
    with pytest.raises(NotVerified):
        make().verify(headers, body)


def test_verify_rejects_a_wrong_secret_and_missing_headers():
    body = b"{}"
    with pytest.raises(NotVerified):
        make().verify(sign(body, secret="other"), body)
    with pytest.raises(NotVerified):
        make().verify({}, body)


def test_verify_rejects_a_timestamp_older_than_five_minutes_but_not_four():
    body = b"{}"
    stale = str(int(NOW) - 301)
    with pytest.raises(NotVerified):
        make().verify(sign(body, stale), body)
    make().verify(sign(body, str(int(NOW) - 240)), body)
    with pytest.raises(NotVerified):
        make().verify(sign(body, str(int(NOW) + 301)), body)


def test_url_verification_handshake_returns_the_challenge():
    body = json.dumps(
        {
            "type": "url_verification",
            "challenge": "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
            "token": "t",
        }
    ).encode()
    assert make().handshake({}, body) == {
        "challenge": "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P"
    }
    assert make().handshake({}, envelope({"type": "app_mention"})) is None
    assert make().handshake({}, b"junk") is None


# -- parse ------------------------------------------------------------------


MENTION = {
    "type": "app_mention",
    "user": "U1",
    "text": f"<@{BOT}> write the notes",
    "ts": "1700000000.000100",
    "channel": "C1",
    "event_ts": "1700000000.000100",
}


def test_app_mention_is_a_question_with_the_mention_removed():
    [event] = parse(MENTION)
    assert (event.kind, event.via, event.text) == ("question", "message", "write the notes")
    assert event.message_key == f"{TEAM}:C1:1700000000.000100"
    assert event.external_thread_key == "1700000000.000100"
    assert event.account_id == TEAM
    assert event.asker_external_id == "U1"
    assert event.asker_trust == "member"
    assert event.chat_kind == "group"
    assert event.external_event_id == "Ev123"


def test_a_mention_inside_a_thread_keeps_the_thread_key():
    [event] = parse({**MENTION, "thread_ts": "1699999999.000001"})
    assert event.external_thread_key == "1699999999.000001"
    assert event.message_id == "1700000000.000100"


def test_direct_message_is_a_question_in_the_fixed_dm_thread():
    dm = {
        "type": "message",
        "channel_type": "im",
        "channel": "D1",
        "user": "U1",
        "text": " hello there ",
        "ts": "1700000001.000200",
    }
    [event] = parse(dm)
    assert (event.chat_kind, event.external_thread_key, event.text) == ("dm", "dm", "hello there")
    assert event.message_key == f"{TEAM}:D1:1700000001.000200"


@pytest.mark.parametrize(
    "event",
    [
        {
            "type": "message",
            "subtype": "message_changed",
            "channel_type": "im",
            "channel": "D1",
            "ts": "1.1",
        },
        {
            "type": "message",
            "subtype": "message_deleted",
            "channel_type": "im",
            "channel": "D1",
            "ts": "1.1",
        },
        {
            "type": "message",
            "subtype": "bot_message",
            "channel_type": "im",
            "channel": "D1",
            "ts": "1.1",
            "bot_id": "B1",
        },
        {
            "type": "message",
            "channel_type": "im",
            "channel": "D1",
            "user": "U1",
            "ts": "1.1",
            "bot_id": "B1",
            "text": "x",
        },
        {
            "type": "message",
            "channel_type": "im",
            "channel": "D1",
            "user": BOT,
            "ts": "1.1",
            "text": "echo",
        },
        {
            "type": "message",
            "channel_type": "channel",
            "channel": "C1",
            "user": "U1",
            "ts": "1.1",
            "text": "not for us",
        },
        {**MENTION, "bot_id": "B9"},
        {**MENTION, "subtype": "message_changed"},
        {"type": "link_shared", "channel": "C1"},
        {"type": "reaction_added", "user": "U1"},
    ],
)
def test_events_not_addressed_to_the_agent_produce_nothing(event):
    assert parse(event) == []


def test_slack_connect_and_guest_askers_are_marked_but_still_returned():
    [external] = parse({**MENTION, "user_team": "T999"})
    assert external.asker_trust == "external"
    [guest] = parse({**MENTION, "user_profile": {"is_restricted": True}})
    assert guest.asker_trust == "guest"
    [member] = parse({**MENTION, "user_team": TEAM})
    assert member.asker_trust == "member"


def test_bot_joining_a_channel_is_a_joined_event_with_the_inviter():
    joined = {
        "type": "member_joined_channel",
        "user": BOT,
        "channel": "C2",
        "channel_type": "C",
        "team": TEAM,
        "inviter": "U1",
    }
    [event] = parse(joined)
    assert (event.kind, event.external_chat_id, event.asker_external_id) == ("joined", "C2", "U1")
    assert event.account_id == TEAM and event.message_key
    [no_inviter] = parse({k: v for k, v in joined.items() if k != "inviter"})
    assert no_inviter.asker_external_id is None
    assert parse({**joined, "user": "U7"}) == []


@pytest.mark.parametrize("kind", ["app_uninstalled", "tokens_revoked"])
def test_uninstall_and_revocation_are_uninstalled_events(kind):
    [event] = parse({"type": kind})
    assert (event.kind, event.account_id, event.external_chat_id) == ("uninstalled", TEAM, TEAM)
    assert "Ev123" in event.message_key


def interactivity(action_id="stop", value="reply-9") -> bytes:
    payload = {
        "type": "block_actions",
        "team": {"id": TEAM, "domain": "d"},
        "user": {"id": "U2", "username": "sam", "team_id": TEAM},
        "api_app_id": "A1",
        "trigger_id": "13345224609.738474920.8088930838d88f008e0",
        "channel": {"id": "C1", "name": "launch"},
        "message": {"ts": "1700000005.000300", "thread_ts": "1700000000.000100"},
        "response_url": "https://hooks.slack.com/actions/T111/1/abc",
        "actions": [
            {
                "action_id": action_id,
                "block_id": "b",
                "value": value,
                "type": "button",
                "action_ts": "1700000006.1",
            }
        ],
    }
    return urlencode({"payload": json.dumps(payload)}).encode()


def test_stop_button_click_is_a_stop_event_with_the_response_url():
    [event] = make().parse({}, interactivity())
    assert (event.kind, event.via, event.action_value) == ("stop", "action", "reply-9")
    assert event.message_key == "act:13345224609.738474920.8088930838d88f008e0"
    assert event.handle == {"response_url": "https://hooks.slack.com/actions/T111/1/abc"}
    assert event.asker_external_id == "U2" and event.account_id == TEAM
    assert event.external_chat_id == "C1"


def test_other_buttons_are_ignored():
    assert make().parse({}, interactivity(action_id="open")) == []
    assert make().parse({}, b"payload=%7Bbroken") == []
    assert make().parse({}, b"junk") == []


# -- OAuth ------------------------------------------------------------------


def test_authorize_url_carries_scopes_redirect_and_state():
    url = urlparse(make().authorize_url("STATE.1"))
    query = parse_qs(url.query)
    assert f"{url.scheme}://{url.netloc}{url.path}" == "https://slack.test/oauth/v2/authorize"
    assert query["client_id"] == ["cid"]
    assert query["scope"] == [
        "app_mentions:read,chat:write,im:history,channels:read,groups:read,files:read,files:write,"
        "channels:join,channels:history,groups:history,users:read,users:read.email"
    ]
    assert query["redirect_uri"] == [
        "https://api.puppyone.test/api/v1/chat-apps/slack/oauth/callback"
    ]
    assert query["state"] == ["STATE.1"]


async def test_exchange_returns_the_team_the_token_and_the_installer():
    calls = Calls(
        lambda method, body: {
            "ok": True,
            "access_token": "xoxb-1",
            "bot_user_id": BOT,
            "team": {"id": TEAM, "name": "Acme"},
            "authed_user": {"id": "U1"},
            "scope": "app_mentions:read,chat:write,files:read,files:write",
        }
    )
    result = await make(calls).exchange("the-code")
    assert result["team_id"] == TEAM and result["team_name"] == "Acme"
    assert result["bot_token"] == "xoxb-1" and result["installer_user_id"] == "U1"
    assert result["scopes"] == ["app_mentions:read", "chat:write", "files:read", "files:write"]
    [(method, body)] = calls.requests
    assert method == "oauth.v2.access"
    assert body["code"] == "the-code" and body["client_secret"] == "csecret"


async def test_exchange_failure_raises():
    calls = Calls(lambda method, body: {"ok": False, "error": "invalid_code"})
    with pytest.raises(PlatformError):
        await make(calls).exchange("bad")


# -- pacing and sending ------------------------------------------------------


def target(**extra) -> Target:
    return Target(
        "slack",
        "C1",
        account_id=TEAM,
        credential="xoxb-1",
        external_thread_key="1700000000.000100",
        reply_to="1700000000.000100",
        asker_external_id="U1",
        **extra,
    )


def test_pacing_values():
    pacing = make().pacing(target())
    assert (pacing.stream_seconds, pacing.stream_chars, pacing.bytes_limit) == (540, 11000, False)
    assert pacing.min_edit_seconds == 1.0


def stream_reply(method, body):
    if method == "chat.postMessage":
        return {"ok": True, "ts": "9.9"}
    return {"ok": True, "ts": "5.5", "channel": "C1"}


async def test_progress_streams_in_the_thread_and_appends_only_the_new_suffix():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("Hello", stop_reply_id="r1"))
    start = calls.of("chat.startStream")[0]
    assert start["thread_ts"] == "1700000000.000100"
    assert (start["recipient_team_id"], start["recipient_user_id"]) == (TEAM, "U1")
    assert start["markdown_text"] == "Hello"
    assert calls.headers[0]["authorization"] == "Bearer xoxb-1"
    sent = await platform.edit(target(), sent, Message("Hello world", stop_reply_id="r1"))
    sent = await platform.edit(target(), sent, Message("Hello world, done", stop_reply_id="r1"))
    assert [b["markdown_text"] for b in calls.of("chat.appendStream")] == [" world", ", done"]
    assert sent.message_id == "5.5"
    # the Stop button is a companion message with action_id "stop"
    [companion] = calls.of("chat.postMessage")
    button = companion["blocks"][0]["elements"][0]
    assert (button["action_id"], button["value"]) == ("stop", "r1")
    assert companion["thread_ts"] == "1700000000.000100"


async def test_final_always_stops_the_stream_and_removes_the_stop_button():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("Hi", stop_reply_id="r1"))
    sent = await platform.edit(
        target(), sent, Message("Hi there", final=True, open_url="https://x.test/o")
    )
    assert calls.methods()[-2:] == ["chat.stopStream", "chat.delete"]
    stop = calls.of("chat.stopStream")[0]
    assert stop["ts"] == "5.5"
    assert "Open in PuppyOne" in json.dumps(stop["blocks"])
    assert calls.of("chat.appendStream")[0]["markdown_text"] == " there"


async def test_stream_rolls_over_at_nine_minutes_and_continues_in_a_new_message():
    clock = FakeClock(NOW)
    ts = iter(["5.5", "6.6"])

    def reply(method, body):
        if method == "chat.startStream":
            return {"ok": True, "ts": next(ts), "channel": "C1"}
        return {"ok": True, "ts": "9.9"}

    calls = Calls(reply)
    platform = make(calls, clock)
    sent = await platform.send(target(), Message("one", stop_reply_id="r1"))
    clock.advance(541)
    sent = await platform.edit(target(), sent, Message("one two", stop_reply_id="r1"))
    assert calls.of("chat.appendStream")[0]["markdown_text"] == " two"
    assert calls.of("chat.stopStream")[0]["ts"] == "5.5"
    assert sent.ref["ts"] is None  # nothing left to say yet; the next text opens a new stream
    sent = await platform.edit(target(), sent, Message("one two three", stop_reply_id="r1"))
    second = calls.of("chat.startStream")[1]
    assert second["markdown_text"] == " three"
    assert sent.message_id == "6.6"
    sent = await platform.edit(target(), sent, Message("one two three!", final=True))
    assert calls.of("chat.stopStream")[-1]["ts"] == "6.6"


async def test_stream_rolls_over_at_11000_characters():
    ts = iter(["5.5", "6.6"])

    def reply(method, body):
        if method == "chat.startStream":
            return {"ok": True, "ts": next(ts)}
        return {"ok": True, "ts": "9.9"}

    calls = Calls(reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("a" * 10_000, stop_reply_id="r1"))
    sent = await platform.edit(
        target(), sent, Message("a" * 10_000 + "b" * 2_500, stop_reply_id="r1")
    )
    assert len(calls.of("chat.appendStream")[0]["markdown_text"]) == 1_000
    assert calls.of("chat.stopStream")[0]["ts"] == "5.5"
    assert calls.of("chat.startStream")[1]["markdown_text"] == "b" * 1_500
    assert sent.message_id == "6.6"


async def test_status_lines_use_post_message_and_chat_update():
    calls = Calls()
    platform = make(calls)
    sent = await platform.send(target(), Message("Queued behind another question."))
    [post] = calls.of("chat.postMessage")
    assert post["thread_ts"] == "1700000000.000100"
    sent = await platform.edit(target(), Sent("9.9", {"mode": "message"}), Message("Starting now."))
    [update] = calls.of("chat.update")
    assert update["ts"] == "9.9" and update["text"] == "Starting now."
    assert sent.message_id == "9.9"


async def test_dm_thread_is_the_question_not_the_dm_key():
    calls = Calls()
    dm = Target(
        "slack",
        "D1",
        chat_kind="dm",
        account_id=TEAM,
        credential="t",
        external_thread_key="dm",
        reply_to="1.5",
    )
    await make(calls).send(dm, Message("hi"))
    assert calls.of("chat.postMessage")[0]["thread_ts"] == "1.5"


async def test_notify_is_ephemeral_to_the_asker():
    calls = Calls()
    await make(calls).notify(target(), "Only the asker can stop this.")
    [body] = calls.of("chat.postEphemeral")
    assert (body["user"], body["channel"], body["thread_ts"]) == ("U1", "C1", "1700000000.000100")


async def test_429_and_ratelimited_become_rate_limited():
    calls = Calls(lambda m, b: (429, {"ok": False, "error": "ratelimited"}, {"Retry-After": "12"}))
    with pytest.raises(RateLimited) as info:
        await make(calls).send(target(), Message("x"))
    assert info.value.retry_after == 12
    calls = Calls(lambda m, b: (200, {"ok": False, "error": "ratelimited"}, {"Retry-After": "3"}))
    with pytest.raises(RateLimited) as info:
        await make(calls).send(target(), Message("x"))
    assert info.value.retry_after == 3


async def test_message_not_found_is_message_gone():
    calls = Calls(lambda m, b: {"ok": False, "error": "message_not_found"})
    with pytest.raises(MessageGone):
        await make(calls).edit(target(), Sent("1.1", {"mode": "message"}), Message("x"))


async def test_other_errors_are_platform_errors_and_never_leak_the_token():
    calls = Calls(lambda m, b: {"ok": False, "error": "token_revoked"})
    with pytest.raises(PlatformError) as info:
        await make(calls).send(target(), Message("x"))
    assert "xoxb" not in str(info.value)


async def test_start_stream_bucket_is_per_workspace_about_twenty_a_minute():
    clock = FakeClock(NOW)
    calls = Calls(stream_reply)
    platform = make(calls, clock)
    for _ in range(20):
        await platform.send(target(), Message("x", stop_reply_id="r"))
    with pytest.raises(RateLimited) as info:
        await platform.send(target(), Message("x", stop_reply_id="r"))
    assert 0 < info.value.retry_after <= 3.1
    other = Target("slack", "C1", account_id="T2", credential="xoxb-2", reply_to="1.1")
    await platform.send(other, Message("x", stop_reply_id="r"))
    clock.advance(3.1)
    await platform.send(target(), Message("x", stop_reply_id="r"))


async def test_chat_update_bucket_allows_fifty_a_minute():
    platform = make(Calls(), FakeClock(NOW))
    sent = Sent("1.1", {"mode": "message"})
    for _ in range(50):
        await platform.edit(target(), sent, Message("x"))
    with pytest.raises(RateLimited):
        await platform.edit(target(), sent, Message("x"))


def test_build_platforms_wires_the_slack_settings():
    class Settings:
        chat_app_platforms = frozenset({"slack"})
        CHAT_APPS_SLACK_CLIENT_ID = "cid"
        CHAT_APPS_SLACK_CLIENT_SECRET = "cs"
        CHAT_APPS_SLACK_SIGNING_SECRET = SIGNING
        CHAT_APPS_SLACK_API_BASE = "https://slack.test/api"
        CHAT_APPS_SLACK_AUTHORIZE_URL = "https://slack.test/authorize"
        PUBLIC_URL = "https://api.puppyone.test"

    built = build_platforms(Settings())
    assert list(built) == ["slack"]
    assert (
        "redirect_uri=https%3A%2F%2Fapi.puppyone.test%2Fapi%2Fv1%2Fchat-apps%2Fslack%2Foauth%2Fcallback"
        in built["slack"].authorize_url("s")
    )


async def test_a_knocking_channel_is_named_by_asking_slack():
    calls = Calls(lambda method, body: {"ok": True, "channel": {"id": "C1", "name": "launch"}})
    platform = make(calls)
    assert await platform.chat_title(target(chat_kind="group")) == "#launch"
    [(method, body)] = calls.requests
    assert (method, body) == ("conversations.info", {"channel": "C1"})
    assert await platform.chat_title(target(chat_kind="dm")) is None
    refused = make(Calls(lambda method, body: {"ok": False, "error": "channel_not_found"}))
    assert await refused.chat_title(target(chat_kind="group")) is None


async def test_status_lines_stay_in_a_stop_message_and_only_the_answer_streams():
    """Real Slack showed "Starting up…ing.md…rice is $29" when status lines streamed."""
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("Starting up…", stop_reply_id="r1", status=True))
    [post] = calls.of("chat.postMessage")
    assert post["text"] == "Starting up…" and "stop" in json.dumps(post["blocks"])
    assert calls.of("chat.startStream") == []
    sent = await platform.edit(
        target(), sent, Message("Reading pricing.md…", stop_reply_id="r1", status=True)
    )
    assert calls.of("chat.update")[-1]["text"] == "Reading pricing.md…"
    sent = await platform.edit(target(), sent, Message("The price", stop_reply_id="r1"))
    assert calls.of("chat.startStream")[0]["markdown_text"] == "The price"
    sent = await platform.edit(
        target(), sent, Message("Waiting for Alex", stop_reply_id="r1", status=True)
    )
    sent = await platform.edit(target(), sent, Message("The price is 39.", final=True))
    assert [b["markdown_text"] for b in calls.of("chat.appendStream")] == [" is 39."]
    assert calls.methods()[-2:] == ["chat.stopStream", "chat.delete"]
    assert calls.of("chat.delete")[0]["ts"] == "9.9"  # the status message that held Stop


async def test_a_fast_answer_replaces_the_status_message_without_a_stream():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("Starting up…", stop_reply_id="r1", status=True))
    await platform.edit(target(), sent, Message("Done.\n\nChanged 1 file: a.md", final=True))
    assert calls.of("chat.startStream") == []
    final = calls.of("chat.update")[-1]
    assert final["text"].startswith("Done.") and "stop" not in json.dumps(final.get("blocks", []))


async def test_an_answer_rewritten_behind_the_stream_is_said_again_in_full():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("Draft one", stop_reply_id="r1"))
    sent = await platform.edit(target(), sent, Message("Final answer", final=True))
    assert calls.of("chat.appendStream") == []
    assert [b["markdown_text"] for b in calls.of("chat.startStream")] == [
        "Draft one",
        "Final answer",
    ]


# -- Phase 2 media: files parsing, private download, v2 external upload ------


def test_app_mention_and_dm_file_share_parse_slack_files_into_attachments():
    files = [
        {
            "id": "F1",
            "name": "bug.png",
            "mimetype": "image/png",
            "size": 1234,
            "url_private_download": "https://files.slack.com/files-pri/T1-F1/download/bug.png",
        },
        {
            "id": "F2",
            "title": "spec.pdf",
            "mimetype": "application/pdf",
            "size": 9999,
            "url_private": "https://files.slack.com/files-pri/T1-F2/spec.pdf",
        },
    ]
    [mention] = parse({**MENTION, "files": files})
    assert mention.has_attachments is True
    assert len(mention.attachments) == 2
    assert mention.attachments[0] == AttachmentRef(
        id="F1",
        name="bug.png",
        mime_type="image/png",
        size=1234,
        url="https://files.slack.com/files-pri/T1-F1/download/bug.png",
    )
    assert mention.attachments[1].name == "spec.pdf"
    assert mention.attachments[1].url == "https://files.slack.com/files-pri/T1-F2/spec.pdf"

    dm_share = {
        "type": "message",
        "subtype": "file_share",
        "channel_type": "im",
        "channel": "D1",
        "user": "U1",
        "text": "",
        "ts": "1700000002.000100",
        "files": [files[0]],
    }
    [dm] = parse(dm_share)
    assert dm.chat_kind == "dm"
    assert dm.text == ""
    assert len(dm.attachments) == 1 and dm.attachments[0].id == "F1"


async def test_download_file_sends_bearer_token_and_detects_missing_scope():
    import httpx

    seen_auth: list[str | None] = []
    png = b"\x89PNG\r\n\x1a\n1234"

    def handler(request: httpx.Request) -> httpx.Response:
        seen_auth.append(request.headers.get("authorization"))
        if "missing-scope" in str(request.url):
            return httpx.Response(200, content=b"<html>login</html>", headers={"content-type": "text/html"})
        if "huge" in str(request.url):
            return httpx.Response(200, content=b"x" * 100, headers={"content-type": "image/png"})
        return httpx.Response(200, content=png, headers={"content-type": "image/png; charset=binary"})

    platform = SlackPlatform(
        "cid",
        "csecret",
        SIGNING,
        "https://api.puppyone.test",
        "https://slack.test/api",
        "https://slack.test/oauth/v2/authorize",
        transport=httpx.MockTransport(handler),
        clock=FakeClock(NOW),
    )
    ref = AttachmentRef(
        id="F1",
        name="bug.png",
        mime_type="image/png",
        size=len(png),
        url="https://files.slack.com/files-pri/T1/bug.png",
    )
    media = await platform.download_file(target(), ref, max_bytes=50)
    assert media.data == png and media.mime_type == "image/png"
    assert seen_auth == ["Bearer xoxb-1"]

    with pytest.raises(PlatformError, match="missing_scope"):
        await platform.download_file(
            target(),
            AttachmentRef(id="F2", name="x.png", mime_type="image/png", url="https://files.slack.com/missing-scope"),
            max_bytes=50,
        )

    with pytest.raises(PlatformError, match="exceeds limit"):
        await platform.download_file(
            target(),
            AttachmentRef(id="F3", name="big.png", mime_type="image/png", url="https://files.slack.com/huge"),
            max_bytes=50,
        )

    for bad_url in (
        "https://evil.example/a.png",
        "http://files.slack.com/files-pri/T1/a.png",
        "http://127.0.0.1:8080/a.png",
        "http://localhost/a.png",
        "https://slack.test/files/a.png",
        "https://files.slack.test/a.png",
    ):
        with pytest.raises(PlatformError, match="rejected"):
            await platform.download_file(
                target(),
                AttachmentRef(id="F4", name="bad.png", mime_type="image/png", url=bad_url),
                max_bytes=50,
            )

    # Tests can inject a custom URL allowlist without loosening production defaults.
    injected = SlackPlatform(
        "cid",
        "csecret",
        SIGNING,
        "https://api.puppyone.test",
        "https://slack.test/api",
        "https://slack.test/oauth/v2/authorize",
        transport=httpx.MockTransport(handler),
        clock=FakeClock(NOW),
        download_url_allowed=lambda u: u.startswith("http://127.0.0.1:9999/"),
    )
    custom = await injected.download_file(
        target(),
        AttachmentRef(
            id="F5",
            name="local.png",
            mime_type="image/png",
            url="http://127.0.0.1:9999/local.png",
        ),
        max_bytes=50,
    )
    assert custom.data == png


async def test_upload_image_uses_slack_external_upload_three_step_flow():
    import httpx

    seen: list[tuple[str, str, str | None, bytes]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            (
                str(request.url),
                request.headers.get("content-type", ""),
                request.headers.get("authorization"),
                request.content,
            )
        )
        if request.url.path.endswith("/files.getUploadURLExternal"):
            return httpx.Response(
                200,
                json={"ok": True, "upload_url": "https://files.slack.com/upload/v1/abc", "file_id": "F99"},
            )
        if str(request.url) == "https://files.slack.com/upload/v1/abc":
            return httpx.Response(200, text="OK")
        if request.url.path.endswith("/files.completeUploadExternal"):
            return httpx.Response(200, json={"ok": True, "files": [{"id": "F99"}]})
        raise AssertionError(f"unexpected request: {request.url}")

    platform = SlackPlatform(
        "cid",
        "csecret",
        SIGNING,
        "https://api.puppyone.test",
        "https://slack.test/api",
        "https://slack.test/oauth/v2/authorize",
        transport=httpx.MockTransport(handler),
        clock=FakeClock(NOW),
    )
    png = b"\x89PNG\r\n\x1a\nSCREEN"
    file_id = await platform.upload_image(
        target(), filename="screenshot.png", mime_type="image/png", data=png
    )
    assert file_id == "F99"
    assert len(seen) == 3

    # Step 1: form-encoded with Bearer auth.
    url1, ct1, auth1, body1 = seen[0]
    assert url1.endswith("/files.getUploadURLExternal")
    assert "application/x-www-form-urlencoded" in ct1
    assert auth1 == "Bearer xoxb-1"
    assert dict(httpx.QueryParams(body1.decode())) == {"filename": "screenshot.png", "length": str(len(png))}

    # Step 2: raw binary POST to signed upload_url WITHOUT Slack Authorization header.
    url2, ct2, auth2, body2 = seen[1]
    assert url2 == "https://files.slack.com/upload/v1/abc"
    assert ct2 == "image/png"
    assert auth2 is None
    assert body2 == png

    # Step 3: JSON completeUploadExternal into target channel & thread.
    url3, ct3, auth3, body3 = seen[2]
    assert url3.endswith("/files.completeUploadExternal")
    assert ct3.startswith("application/json")
    assert auth3 == "Bearer xoxb-1"
    completed = json.loads(body3)
    assert completed["files"] == [{"id": "F99", "title": "screenshot.png"}]
    assert completed["channel_id"] == "C1"
    assert completed["thread_ts"] == "1700000000.000100"


# -- best practice: threads, removal, approvals, the workspace ---------------

THREAD_REPLY = {
    "type": "message",
    "channel_type": "channel",
    "channel": "C1",
    "user": "U2",
    "text": " add day 3 ",
    "ts": "1700000009.000200",
    "thread_ts": "1700000000.000100",
}


def test_a_thread_reply_without_a_mention_is_an_unaddressed_question():
    [event] = parse(THREAD_REPLY)
    assert (event.kind, event.text, event.unaddressed) == ("question", "add day 3", True)
    assert event.external_thread_key == "1700000000.000100"
    assert event.message_key == f"{TEAM}:C1:1700000009.000200"
    assert event.payload()["unaddressed"] is True
    [private] = parse({**THREAD_REPLY, "channel_type": "group", "channel": "G1"})
    assert private.external_chat_id == "G1"


@pytest.mark.parametrize(
    "change",
    [
        {"text": f"<@{BOT}> add day 3"},  # a mention arrives as app_mention instead
        {"thread_ts": "1700000009.000200"},  # a thread's first message
        {"thread_ts": None},  # not in a thread
        {"user": BOT},
        {"subtype": "message_changed"},
        {"bot_id": "B1"},
    ],
)
def test_other_channel_messages_are_not_thread_replies(change):
    event = {key: value for key, value in {**THREAD_REPLY, **change}.items() if value is not None}
    assert parse(event) == []


def test_mentions_stay_addressed_questions():
    [event] = parse(MENTION)
    assert event.unaddressed is False and "unaddressed" not in event.payload()


def test_being_removed_from_a_channel_is_a_left_event():
    [kicked] = parse({"type": "member_left_channel", "user": BOT, "channel": "C2"})
    assert (kicked.kind, kicked.external_chat_id, kicked.account_id) == ("left", "C2", TEAM)
    assert parse({"type": "member_left_channel", "user": "U7", "channel": "C2"}) == []
    [archived] = parse({"type": "channel_left", "channel": "C3"})
    assert (archived.kind, archived.external_chat_id) == ("left", "C3")
    [private] = parse({"type": "group_left", "channel": "G4"})
    assert private.external_chat_id == "G4"


def test_approve_and_deny_presses_carry_the_reply_and_the_tool_call():
    [approve] = make().parse({}, interactivity("approve", "reply-9|call-3"))
    assert (approve.kind, approve.action_value) == ("approve", "allow|reply-9|call-3")
    [deny] = make().parse({}, interactivity("deny", "reply-9|call-3"))
    assert (deny.kind, deny.action_value) == ("approve", "deny|reply-9|call-3")
    assert deny.asker_external_id == "U2"


async def test_a_waiting_step_shows_approve_and_deny_next_to_stop():
    calls = Calls(stream_reply)
    platform = make(calls)
    waiting = Message(
        "Waiting for Alex to approve: bash rm a.md",
        stop_reply_id="r1",
        status=True,
        approval=("r1", "call-3"),
    )
    await platform.send(target(), waiting)
    [post] = calls.of("chat.postMessage")
    [actions] = [block for block in post["blocks"] if block["type"] == "actions"]
    assert [(b["action_id"], b.get("value")) for b in actions["elements"]] == [
        ("approve", "r1|call-3"),
        ("deny", "r1|call-3"),
        ("stop", "r1"),
    ]
    assert actions["elements"][0]["style"] == "primary"


async def test_buttons_and_links_speak_the_chat_language():
    calls = Calls(stream_reply)
    platform = make(calls)
    zh = target(locale="zh")
    await platform.send(zh, Message("需要 Alex 同意", stop_reply_id="r1", approval=("r1", "c"), status=True))
    labels = [b["text"]["text"] for b in calls.of("chat.postMessage")[0]["blocks"][1]["elements"]]
    assert labels == ["同意", "拒绝", "停下"]
    await platform.send(zh, Message("做完了。", final=True, open_url="https://x.test/o"))
    assert "<https://x.test/o|在 PuppyOne 打开>" in json.dumps(
        calls.of("chat.postMessage")[-1]["blocks"], ensure_ascii=False
    )


async def test_while_the_answer_streams_the_stop_message_asks_for_approval_then_goes_back():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), Message("The plan", stop_reply_id="r1"))
    sent = await platform.edit(
        target(),
        sent,
        Message("Waiting for Alex to approve: bash rm a.md", stop_reply_id="r1", status=True,
                approval=("r1", "call-3")),
    )
    asking = calls.of("chat.update")[-1]
    assert asking["ts"] == "9.9" and asking["text"].startswith("Waiting for Alex")
    assert "approve" in json.dumps(asking["blocks"])
    updates = len(calls.of("chat.update"))
    # The same wait again: nothing to change.
    sent = await platform.edit(
        target(),
        sent,
        Message("Waiting for Alex to approve: bash rm a.md", stop_reply_id="r1", status=True,
                approval=("r1", "call-3")),
    )
    assert len(calls.of("chat.update")) == updates
    sent = await platform.edit(target(), sent, Message("The plan is done", stop_reply_id="r1"))
    back = calls.of("chat.update")[-1]
    assert back["ts"] == "9.9" and "approve" not in json.dumps(back["blocks"])
    assert [b["markdown_text"] for b in calls.of("chat.appendStream")] == [" is done"]


async def test_the_workspace_channels_are_read_page_by_page():
    pages = {
        None: {"channels": [{"id": "C1", "name": "general", "is_member": True, "num_members": 9}],
               "response_metadata": {"next_cursor": "p2"}},
        "p2": {"channels": [{"id": "G1", "name": "secret", "is_private": True, "is_member": True}],
               "response_metadata": {"next_cursor": ""}},
    }
    calls = Calls(lambda method, body: {"ok": True, **pages[body.get("cursor")]})
    found, complete = await make(calls).list_channels("xoxb-1", TEAM)
    assert complete and found == [
        {"id": "C1", "name": "general", "private": False, "member": True, "members": 9},
        {"id": "G1", "name": "secret", "private": True, "member": True, "members": None},
    ]
    first = calls.of("conversations.list")[0]
    assert first["types"] == "public_channel,private_channel" and first["exclude_archived"] == "true"
    assert calls.headers[0]["authorization"] == "Bearer xoxb-1"


async def test_a_huge_workspace_is_cut_and_says_so():
    calls = Calls(lambda method, body: {
        "ok": True,
        "channels": [{"id": f"C{body.get('cursor') or 0}", "name": "x"}],
        "response_metadata": {"next_cursor": str(int(body.get("cursor") or 0) + 1)},
    })
    found, complete = await make(calls).list_channels("xoxb-1", TEAM)
    assert not complete and len(found) == 5


async def test_joining_finding_people_and_reading_a_channel():
    def reply(method, body):
        if method == "users.lookupByEmail":
            if body["email"] == "nobody@x.test":
                return {"ok": False, "error": "users_not_found"}
            return {"ok": True, "user": {"id": "U5"}}
        if method == "users.info":
            return {"ok": True, "user": {"id": body["user"], "profile": {"email": " Mia@X.test "}}}
        if method == "conversations.info":
            return {"ok": True, "channel": {"id": "C1", "name": "kyoto", "is_archived": True}}
        return {"ok": True}

    calls = Calls(reply)
    platform = make(calls)
    await platform.join("xoxb-1", TEAM, "C1")
    assert calls.of("conversations.join") == [{"channel": "C1"}]
    assert await platform.find_user("xoxb-1", TEAM, "mia@x.test") == "U5"
    assert await platform.find_user("xoxb-1", TEAM, "nobody@x.test") is None
    assert await platform.user_email(target(), "U5") == "mia@x.test"
    info = await platform.channel_info("xoxb-1", TEAM, "C1")
    assert (info["name"], info["archived"], info["member"]) == ("kyoto", True, False)


async def test_bots_and_deactivated_people_have_no_email():
    calls = Calls(lambda method, body: {"ok": True, "user": {"is_bot": True, "profile": {"email": "b@x.test"}}})
    assert await make(calls).user_email(target(), "U9") is None


async def test_user_name_priority_cache_and_failure_fallback():
    now = [1000.0]
    responses = {
        "U1": {
            "ok": True,
            "user": {
                "name": "lin_handle",
                "real_name": "Lin Real",
                "profile": {"display_name": " 小林 ", "real_name": "Lin Real"},
            },
        },
        "U2": {
            "ok": True,
            "user": {
                "name": "jie_handle",
                "real_name": "阿杰",
                "profile": {"display_name": "   "},
            },
        },
        "U3": {
            "ok": True,
            "user": {
                "name": "yu_handle",
                "real_name": "",
                "profile": {"display_name": ""},
            },
        },
        "U4": {"ok": False, "error": "user_not_found"},
        "U5": {
            "ok": True,
            "user": {
                "name": "mia",
                "real_name": "Mia",
                "profile": {"display_name": "Mia Display", "email": "mia@x.test"},
            },
        },
    }
    calls = Calls(lambda method, body: responses[body["user"]])
    platform = make(calls, clock=lambda: now[0])

    # Priority: profile.display_name -> real_name -> name
    assert await platform.user_name(target(), "U1") == "小林"
    assert await platform.user_name(target(), "U2") == "阿杰"
    assert await platform.user_name(target(), "U3") == "yu_handle"
    assert len(calls.of("users.info")) == 3

    # Cached for ~1 hour per (workspace, user)
    now[0] += 1800.0
    assert await platform.user_name(target(), "U1") == "小林"
    assert len(calls.of("users.info")) == 3

    # Different workspace is cached separately
    other_team = Target("slack", "C1", account_id="TOTHER", credential="xoxb-1")
    assert await platform.user_name(other_team, "U1") == "小林"
    assert len(calls.of("users.info")) == 4

    # Expires after 1 hour and refreshes
    responses["U1"] = {"ok": True, "user": {"name": "lin_new", "profile": {"display_name": "小林新"}}}
    now[0] += 2000.0
    assert await platform.user_name(target(), "U1") == "小林新"
    assert len(calls.of("users.info")) == 5

    # user_email populates the name cache so user_name makes no second call
    assert await platform.user_email(target(), "U5") == "mia@x.test"
    assert len(calls.of("users.info")) == 6
    assert await platform.user_name(target(), "U5") == "Mia Display"
    assert len(calls.of("users.info")) == 6

    # Failure returns None without raising and is not cached so recovery works
    assert await platform.user_name(target(), "U4") is None
    assert len(calls.of("users.info")) == 7
    responses["U4"] = {"ok": True, "user": {"real_name": "Recovered"}}
    assert await platform.user_name(target(), "U4") == "Recovered"
    assert len(calls.of("users.info")) == 8


# -- the step list (Slack's plan) ----------------------------------------------


def listed(text, *steps, status=True, final=False, title="Working…", **extra):
    """A message with Slack's step list: ``steps`` are (id, status) pairs."""
    return Message(
        text,
        stop_reply_id=None if final else "r1",
        status=status and not final,
        final=final,
        steps=tuple(Step(i, f"Read {i}.md", state) for i, state in steps),
        steps_title=title,
        **extra,
    )


def tasks(body):
    return [(c["id"], c["status"]) for c in body["chunks"] if c["type"] == "task_update"]


def words_of(body):
    return "".join(c["text"] for c in body["chunks"] if c["type"] == "markdown_text")


async def test_steps_and_the_answer_stream_in_one_message_with_slacks_step_list():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), listed("Starting up…"))
    # No step yet: a plain status message with Stop, as before.
    assert calls.methods() == ["chat.postMessage"]
    sent = await platform.edit(target(), sent, listed("Reading a.md…", ("c1", "in_progress")))
    [start] = calls.of("chat.startStream")
    assert start["task_display_mode"] == "plan" and "markdown_text" not in start
    assert start["chunks"][0] == {"type": "plan_update", "title": "Working…"}
    assert tasks(start) == [("c1", "in_progress")]
    assert (start["thread_ts"], start["recipient_user_id"]) == ("1700000000.000100", "U1")
    # The status message now holds only Stop.
    assert calls.of("chat.update")[-1]["ts"] == "9.9"
    assert "Reading" not in json.dumps(calls.of("chat.update")[-1])
    sent = await platform.edit(
        target(), sent, listed("Reading b.md…", ("c1", "complete"), ("c2", "in_progress"))
    )
    step = calls.of("chat.appendStream")[-1]
    assert tasks(step) == [("c1", "complete"), ("c2", "in_progress")]
    assert all(c["type"] == "task_update" for c in step["chunks"])  # the title is unchanged
    sent = await platform.edit(
        target(),
        sent,
        listed("The price", ("c1", "complete"), ("c2", "in_progress"), status=False),
    )
    assert calls.of("chat.appendStream")[-1]["chunks"] == [
        {"type": "markdown_text", "text": "The price"}
    ]
    sent = await platform.edit(
        target(),
        sent,
        listed(
            "The price is 39.",
            ("c1", "complete"),
            ("c2", "complete"),
            final=True,
            title="2 steps",
            open_url="https://x.test/o",
        ),
    )
    last = calls.of("chat.appendStream")[-1]
    assert last["chunks"][0] == {"type": "plan_update", "title": "2 steps"}
    assert tasks(last) == [("c2", "complete")] and words_of(last) == " is 39."
    assert calls.methods()[-2:] == ["chat.stopStream", "chat.delete"]
    assert "Open in PuppyOne" in json.dumps(calls.of("chat.stopStream")[0]["blocks"])
    assert len(calls.of("chat.startStream")) == 1  # one message all the way


async def test_an_answer_without_steps_has_no_empty_list_above_it():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(target(), listed("Hello", status=False))
    [start] = calls.of("chat.startStream")
    assert start["chunks"] == [{"type": "markdown_text", "text": "Hello"}]
    await platform.edit(target(), sent, listed("Hello there", final=True, title="0 steps"))
    assert calls.of("chat.appendStream")[0]["chunks"] == [
        {"type": "markdown_text", "text": " there"}
    ]


async def test_a_step_waiting_for_the_owner_asks_in_the_stop_message_at_once():
    calls = Calls(stream_reply)
    platform = make(calls)
    sent = await platform.send(
        target(),
        listed("Waiting for Alex to approve: bash rm a.md", ("c3", "pending"),
               approval=("r1", "c3")),
    )
    assert tasks(calls.of("chat.startStream")[0]) == [("c3", "pending")]
    [companion] = calls.of("chat.postMessage")
    assert companion["text"].startswith("Waiting for Alex")
    assert [b["action_id"] for b in companion["blocks"][-1]["elements"]] == [
        "approve", "deny", "stop",
    ]
    assert sent.ref["approval"] == "c3"
    # Approved: the Stop message goes back to just Stop; the step runs.
    await platform.edit(target(), sent, listed("Running a command…", ("c3", "in_progress")))
    assert "approve" not in json.dumps(calls.of("chat.update")[-1]["blocks"])
    assert tasks(calls.of("chat.appendStream")[-1]) == [("c3", "in_progress")]


async def test_a_workspace_that_refuses_the_list_streams_the_answer_alone_as_before():
    def reply(method, body):
        if method == "chat.startStream" and "chunks" in body:
            return {"ok": False, "error": "invalid_arguments"}
        return stream_reply(method, body)

    calls = Calls(reply)
    platform = make(calls)
    sent = await platform.send(target(), listed("Starting up…"))
    sent = await platform.edit(target(), sent, listed("Reading a.md…", ("c1", "in_progress")))
    # Refused: the status line stays in its message, as before.
    assert calls.of("chat.update")[-1]["text"] == "Reading a.md…"
    assert sent.ref == {"mode": "message"}
    sent = await platform.edit(
        target(), sent, listed("The price", ("c1", "complete"), status=False)
    )
    # Not asked twice: the answer streams as markdown at once.
    assert [("chunks" in b, b.get("markdown_text")) for b in calls.of("chat.startStream")] == [
        (True, None),
        (False, "The price"),
    ]
    await platform.edit(target(), sent, listed("The price is 39.", ("c1", "complete"), final=True))
    assert calls.of("chat.appendStream")[-1] == {
        "channel": "C1",
        "ts": "5.5",
        "markdown_text": " is 39.",
    }
    # An answer that was already there streams as markdown on refusal.
    calls = Calls(reply)
    sent = await make(calls).send(target(), listed("Hi", ("c1", "complete"), status=False))
    assert calls.of("chat.startStream")[-1]["markdown_text"] == "Hi"
    assert sent.ref["plan"] is False


async def test_a_refused_step_drops_the_list_but_keeps_the_answer():
    def reply(method, body):
        if method == "chat.appendStream" and any(
            c["type"] == "task_update" for c in body.get("chunks", [])
        ):
            return {"ok": False, "error": "invalid_chunks"}
        return stream_reply(method, body)

    calls = Calls(reply)
    platform = make(calls)
    sent = await platform.send(target(), listed("The", ("c1", "in_progress"), status=False))
    sent = await platform.edit(
        target(), sent, listed("The price", ("c1", "complete"), status=False)
    )
    assert calls.of("chat.appendStream")[-1]["chunks"] == [
        {"type": "markdown_text", "text": " price"}
    ]
    assert sent.ref["tasks_off"] is True
    await platform.edit(target(), sent, listed("The price!", ("c1", "complete"), final=True))
    assert words_of(calls.of("chat.appendStream")[-1]) == "!"


async def test_the_list_goes_on_in_a_new_message_when_the_stream_runs_out_of_time():
    clock = FakeClock(NOW)
    ts = iter(["5.5", "6.6"])

    def reply(method, body):
        if method == "chat.startStream":
            return {"ok": True, "ts": next(ts)}
        return {"ok": True, "ts": "9.9"}

    calls = Calls(reply)
    platform = make(calls, clock)
    sent = await platform.send(target(), listed("Reading…", ("c1", "in_progress")))
    clock.advance(541)
    sent = await platform.edit(
        target(), sent, listed("Reading…", ("c1", "complete"), ("c2", "in_progress"))
    )
    assert calls.of("chat.stopStream")[0]["ts"] == "5.5"
    second = calls.of("chat.startStream")[1]
    # The new message lists every step again, with the title.
    assert second["chunks"][0]["type"] == "plan_update"
    assert tasks(second) == [("c1", "complete"), ("c2", "in_progress")]
    assert sent.message_id == "6.6"


async def test_more_than_fifty_steps_keep_forty_nine_and_count_the_rest():
    calls = Calls(stream_reply)
    many = [(f"c{i}", "complete") for i in range(60)]
    await make(calls).send(target(), listed("Working…", *many))
    shown = calls.of("chat.startStream")[0]["chunks"][1:]
    assert len(shown) == 50
    assert shown[-1]["id"] == "more" and shown[-1]["title"] == "11 more steps"
    # Its count changes with each step; details would pile up under it.
    assert "details" not in shown[-1]


async def test_a_steps_details_are_said_once_and_a_new_line_goes_under_them():
    # Slack adds a step's details to what it already shows: resending them on
    # a status change showed "/workspace/repo/workspace/repo" in a real workspace.
    calls = Calls(stream_reply)
    platform = make(calls)

    def working(status, details):
        step = Step("c1", "Run a command", status, details)
        return Message(
            "Working…", stop_reply_id="r1", status=True, steps=(step,), steps_title="Working…"
        )

    sent = await platform.send(target(), working("in_progress", "ls -la"))
    [start] = calls.of("chat.startStream")
    assert start["chunks"][1]["details"] == "ls -la"
    sent = await platform.edit(target(), sent, working("complete", "ls -la"))
    [done] = [c for c in calls.of("chat.appendStream")[-1]["chunks"] if c["type"] == "task_update"]
    assert done["status"] == "complete" and "details" not in done
    await platform.edit(target(), sent, working("error", "Lin said no."))
    [note] = [c for c in calls.of("chat.appendStream")[-1]["chunks"] if c["type"] == "task_update"]
    assert note["details"] == "\nLin said no."
