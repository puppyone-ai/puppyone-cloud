"""Relay: a Run as it is now -> what its one chat message says, per state and pace."""

from datetime import UTC, datetime, timedelta

import pytest

from src.platform.chat_apps.ports import Message, Pacing
from src.platform.chat_apps.relay import (
    changed_files,
    digest,
    due,
    knock_refusal,
    notice_text,
    render,
    stop_refusal,
    truncate,
    welcome_code,
)

NOW = datetime(2026, 11, 25, 12, 0, tzinfo=UTC)
TELEGRAM = Pacing(min_edit_seconds=3.0, max_text=4096)


def run(state, *, text="", tools=(), code=None, seconds=20, publication=None):
    return {
        "id": "r1",
        "state": state,
        "session_id": "s1",
        "snapshot": {"text": text, **({"code": code} if code else {})},
        "tools": list(tools),
        "publication": publication,
        "created_at": NOW.isoformat(),
        "updated_at": (NOW + timedelta(seconds=seconds)).isoformat(),
    }


def tool(name, state="succeeded", **data):
    return {"name": name, "state": state, "input": data}


def show(value, pacing=TELEGRAM):
    return render(
        value,
        reply_id="rep",
        owner="Alex",
        asker="Mia",
        open_url="https://web/open/projects/p?session=s1",
        pacing=pacing,
        now=NOW,
    )


def test_progress_says_only_the_current_step_with_stop():
    assert show(run("queued")).message.text == "Starting up…"
    reading = show(run("running", tools=[tool("read", path="/workspace/repo/pricing.md")]))
    assert reading.message.text == "Reading pricing.md…"
    assert reading.message.stop_reply_id == "rep" and not reading.finished
    assert show(run("running", tools=[tool("edit", path="a/b.md")])).message.text == "Editing b.md…"
    assert (
        show(run("running", tools=[tool("bash", command="ls")])).message.text
        == "Running a command…"
    )
    assert show(run("running")).message.text == "Working…"
    assert show(run("running", text="The price is")).message.text == "The price is"


def test_waiting_for_approval_names_the_owner_and_the_action_without_buttons():
    waiting = show(
        run("waiting_approval", tools=[tool("bash", "waiting", command="git reset --hard")])
    )
    assert waiting.message.text == "Waiting for Alex to approve in PuppyOne: bash git reset --hard"
    assert waiting.message.button is None
    denied = show(run("running", tools=[tool("bash", "rejected", command="rm -r x")]))
    assert denied.message.text == "Denied by Alex."


def test_finished_runs():
    done = show(
        run(
            "succeeded",
            text="Done, it is 29 now.",
            tools=[tool("edit", path="/workspace/repo/pricing.md")],
            seconds=30,
        )
    )
    assert done.finished and done.message.final and done.units == 1 and not done.done_notice
    assert done.message.text == "Done, it is 29 now.\n\nChanged 1 file: pricing.md"
    assert done.message.open_url.endswith("session=s1") and done.message.stop_reply_id is None
    long = show(run("succeeded", text="ok", seconds=61))
    assert long.done_notice and long.units == 2
    assert (
        show(run("stopped", code="approval_expired")).message.text
        == "No answer in 30 minutes. Stopped."
    )
    stopped = show(run("stopped", tools=[tool("write", path="notes.md")]))
    assert stopped.message.text == "Stopped. Changed so far: notes.md"
    assert show(run("outcome_unknown")).message.text.startswith("I lost track of this one.")
    assert show(run("failed")).message.text == notice_text("failed")
    partway = show(run("failed", tools=[tool("edit", path="a.md")]))
    assert partway.message.text == "Something went wrong partway. Changed so far: a.md"
    hours = show(run("failed", code="runtime_credit_unavailable"))
    assert hours.message.text == (
        "This space has run out of cloud computer hours. "
        "Check the plan with the space owner or wait for the monthly reset."
    )
    assert notice_text("no_hours", "zh", name="小林") == (
        "这个空间的云电脑时长已用完。请联系空间所有者核对套餐，或等待下次月度重置。"
    )
    # Out of AI credit: say so, not "ask again" (a real Slack run said that).
    credit = show(run("failed", code="ai_balance_insufficient"))
    assert credit.message.text == "Alex is out of AI credit. Add some in PuppyOne, then ask again."
    assert long.notice_word == "done_notice"


def test_a_long_run_that_did_not_finish_is_never_announced_as_done():
    for state in ("failed", "stopped", "outcome_unknown"):
        ended = show(run(state, seconds=70))
        assert ended.done_notice and ended.notice_word == "ended_notice"
    zh = notice_text("no_credit", "zh", name="小林")
    assert zh == "小林 的 AI 额度用完了。在 PuppyOne 里加一点，再来问我。"


def test_changed_files_prefer_the_publication_then_tool_paths():
    assert changed_files(run("succeeded", publication={"paths": ["b", "a"]})) == ["a", "b"]
    tools = [
        tool("edit", path="/workspace/repo/x.md"),
        tool("write", path="/workspace/repo/x.md"),
        tool("write", "rejected", path="y.md"),
        tool("read", path="z.md"),
    ]
    assert changed_files(run("succeeded", tools=tools)) == ["x.md"]


@pytest.mark.parametrize(
    ("pacing", "text", "limit"),
    [
        (Pacing(3.0, 4096), "x" * 5000, 4096),
        (Pacing(2.0, 20480, bytes_limit=True), "汉" * 9000, 20480),
    ],
)
def test_long_answers_are_cut_not_split(pacing, text, limit):
    cut = truncate(text, pacing, "Open in PuppyOne")
    size = len(cut.encode()) if pacing.bytes_limit else len(cut)
    assert size <= limit and cut.endswith("…")


def test_edits_wait_for_the_platform_pace_except_the_final():
    assert due(None, TELEGRAM, NOW, False)
    assert not due(NOW - timedelta(seconds=1), TELEGRAM, NOW, False)
    assert due(NOW - timedelta(seconds=3), TELEGRAM, NOW, False)
    assert due(NOW, TELEGRAM, NOW, True)


def test_unchanged_content_has_the_same_digest():
    assert digest(Message("a")) == digest(Message("a"))
    assert digest(Message("a")) != digest(Message("a", final=True))


def test_the_hello_says_how_to_ask_there():
    assert welcome_code("telegram", "group") == "welcome_telegram"
    assert welcome_code("slack", "group") == "welcome_slack_card"
    assert welcome_code("wecom", "group") == "welcome"
    assert welcome_code("telegram", "dm") == welcome_code("slack", "dm") == "welcome_dm"
    assert notice_text("welcome_dm") == "I'm in. Send me a message to ask."


def test_stop_refusal_names_each_person_once():
    assert stop_refusal("Mia", "Alex") == "Only Mia or Alex can stop this."
    assert stop_refusal("Alex", "Alex") == "Only Alex can stop this."


def test_notice_copy():
    assert notice_text("only_owner", name="Alex") == "Only Alex can ask me here."
    assert notice_text("welcome", mention="@PuppyOne", name="Alex").startswith(
        "I'm in. Mention @PuppyOne to ask."
    )


def test_status_lines_are_marked_so_a_stream_never_appends_them():
    assert show(run("queued")).message.status
    assert show(run("running", tools=[{"name": "read", "state": "executing"}])).message.status
    assert not show(run("running", text="The price")).message.status
    assert not show(run("succeeded", text="Done.")).message.status


def test_gateway_reports_reach_the_structured_log():
    """`chat_app_final_undelivered` carries why; the log bridge must keep it."""
    import logging

    from loguru import logger as loguru_logger

    from src.utils.logging_setup import InterceptHandler

    captured = []
    sink = loguru_logger.add(lambda message: captured.append(message.record), level="INFO")
    try:
        record = logging.LogRecord("chat", logging.WARNING, __file__, 1, "probe", None, None)
        record.chat_app = {"reply": "r1", "error": "telegram refused"}
        InterceptHandler().emit(record)
    finally:
        loguru_logger.remove(sink)
    assert captured[-1]["extra"]["chat_app"] == {"reply": "r1", "error": "telegram refused"}


def test_a_knock_that_did_not_work_says_why_in_the_platform_s_words():
    assert knock_refusal("telegram", {"knocked": False}) == "link_expired"
    assert knock_refusal("wecom", {"knocked": False}) == "code_expired"
    assert knock_refusal("wecom", {"knocked": False, "reason": "already_connected"}) == (
        "already_added"
    )
    assert "Add to chat" in notice_text("link_expired")


def test_a_slack_answer_says_how_to_continue_and_keeps_it_within_the_limit():
    hint = notice_text("continue_slack", mention="@PuppyOne")
    assert hint == "Mention @PuppyOne again to continue."

    def answer(text, state="succeeded", pacing=TELEGRAM):
        return render(
            run(state, text=text),
            reply_id="rep",
            owner="Alex",
            asker="Mia",
            open_url="https://web/open/projects/p",
            pacing=pacing,
            now=NOW,
            follow_up=hint,
        ).message.text

    assert answer("Done.") == f"Done.\n\n{hint}"
    tight = Pacing(min_edit_seconds=1.0, max_text=120)
    long = answer("x" * 500, pacing=tight)
    assert long.endswith(hint) and len(long) <= 120
    assert hint not in answer("", state="failed")
    assert "thread" not in notice_text("welcome_slack", mention="@PuppyOne", name="Alex")


# -- languages and approvals ---------------------------------------------------


def show_in(value, locale="zh", approvals=False):
    return render(
        value,
        reply_id="rep",
        owner="小林",
        asker="阿杰",
        open_url="https://web/open/projects/p?session=s1",
        pacing=TELEGRAM,
        now=NOW,
        locale=locale,
        approvals=approvals,
    )


def test_a_chinese_chat_hears_chinese_progress_and_endings():
    assert show_in(run("queued")).message.text == "正在启动…"
    reading = show_in(run("running", tools=[tool("read", path="/workspace/repo/行程.md")]))
    assert reading.message.text == "正在读 行程.md…"
    done = show_in(run("succeeded", publication={"paths": ["a.md", "b.md"]}))
    assert done.message.text == "做完了。\n\n改了 2 个文件: a.md, b.md"
    assert show_in(run("stopped")).message.text == "已停下。"
    assert show_in(run("failed")).message.text.startswith("我们这边出了问题")
    assert notice_text("only_members", "zh") == "这里只有这个项目的成员能叫我。"
    assert notice_text("only_members") == "Only members of this project can ask me here."
    assert notice_text("queued", "fr") == "I'll get to this next."  # unknown: English


def test_a_waiting_step_carries_approve_only_where_the_owner_can_press_it():
    waiting = run(
        "waiting_approval",
        tools=[
            {
                "call_id": "call-3",
                "name": "bash",
                "state": "waiting",
                "input": {"command": "rm a.md"},
            }
        ],
    )
    here = show_in(waiting, approvals=True).message
    assert here.text == "需要 小林 同意：bash rm a.md" and here.approval == ("rep", "call-3")
    elsewhere = show_in(waiting).message
    assert (
        elsewhere.text == "需要 小林 在 PuppyOne 里同意：bash rm a.md"
        and elsewhere.approval is None
    )
    assert digest(here) != digest(Message(here.text, stop_reply_id="rep", status=True))


def test_every_notice_exists_in_every_language():
    from src.platform.chat_apps.words import NOTICES, WORDS

    assert NOTICES["en"].keys() == NOTICES["zh"].keys()
    assert WORDS["en"].keys() == WORDS["zh"].keys()


def test_the_slack_card_says_who_may_ask_and_how_threads_continue():
    from src.platform.chat_apps.relay import welcome_values

    values = welcome_values(
        {"locale": "zh", "who_can_ask": "members", "project_name": "京都五日游"},
        {"name": "小林"},
        thread_replies=True,
    )
    card = notice_text("welcome_slack_card", "zh", mention="@PuppyOne", name="小林", **values)
    assert card == (
        "大家好，我是 PuppyOne，在「京都五日游」这台云电脑上干活，能读写里面的文件。\n"
        "• 在频道里 @PuppyOne，交给我一件事\n"
        "• 直接回复我就能继续，不用再 @\n"
        "• 项目成员都能叫我；有风险的改动由 小林 批准"
    )
    owner_only = welcome_values({"who_can_ask": "owner"}, {"name": "Alex"}, thread_replies=False)
    assert owner_only["who"] == "Only Alex can ask me"
    assert owner_only["thread_line"] == "Mention me again to continue"


SLACK = Pacing(min_edit_seconds=1.0, max_text=12_000, steps=True)


def call(call_id, name, state, **data):
    return {"call_id": call_id, "name": name, "state": state, "input": data}


def test_a_step_list_names_each_tool_call_the_same_before_and_after():
    tools = [
        call("c1", "read", "completed", path="/workspace/repo/行程.md"),
        call("c2", "edit", "executing", path="/workspace/repo/行程.md"),
        call("c3", "bash", "approved", command="ls   -la\n  /workspace"),
        call("c4", "grep", "executing", pattern="岚山"),
    ]
    message = show(run("running", tools=tools), pacing=SLACK).message
    assert message.steps_title == "Working…"
    assert [(s.id, s.title, s.status, s.details) for s in message.steps] == [
        ("c1", "Read 行程.md", "complete", ""),
        ("c2", "Edit 行程.md", "in_progress", ""),
        ("c3", "Run a command", "in_progress", "ls -la /workspace"),
        ("c4", "Search for 岚山", "in_progress", ""),
    ]
    zh = render(
        run("running", tools=tools[:1]),
        reply_id="rep",
        owner="小林",
        asker="阿杰",
        open_url="u",
        pacing=SLACK,
        now=NOW,
        locale="zh",
    ).message
    assert (zh.steps_title, zh.steps[0].title) == ("正在干活…", "读 行程.md")


def test_listing_and_searching_read_as_what_the_agent_looks_at():
    tools = [
        call("c1", "ls", "completed", path="/workspace/repo"),
        call("c2", "ls", "completed", path="/workspace/repo/Learn more/"),
        call("c3", "find", "completed", pattern="*.md", path="/workspace/repo/Context"),
        call("c4", "grep", "completed", pattern="京都", path="."),
    ]
    steps = show(run("running", tools=tools), pacing=SLACK).message.steps
    assert [(s.title, s.details) for s in steps] == [
        ("Look through the project", ""),
        ("Look in Learn more", ""),
        ("Find *.md", "Context"),
        ("Search for 京都", ""),
    ]
    zh = render(
        run("running", tools=tools[:2]),
        reply_id="rep",
        owner="小林",
        asker="阿杰",
        open_url="u",
        pacing=SLACK,
        now=NOW,
        locale="zh",
    ).message.steps
    assert [s.title for s in zh] == ["看项目里有什么", "看 Learn more 文件夹"]


def test_platforms_without_a_step_list_get_none_and_keep_their_digest():
    tools = [call("c1", "read", "completed", path="a.md")]
    plain = show(run("running", tools=tools)).message
    assert (plain.steps, plain.steps_title) == ((), None)
    assert digest(plain) == digest(Message(plain.text, stop_reply_id="rep", status=True))
    listed = show(run("running", tools=tools), pacing=SLACK).message
    done = show(run("running", tools=[{**tools[0], "state": "executing"}]), pacing=SLACK).message
    # The same line with another status is a change worth sending.
    assert listed.text == done.text and digest(listed) != digest(done)


def test_a_waiting_step_says_where_to_approve_and_a_denied_one_who_denied():
    waiting = run("waiting_approval", tools=[call("c1", "bash", "waiting", command="rm a.md")])
    there = show(waiting, pacing=SLACK).message
    assert there.steps[0].status == "pending"
    assert there.steps[0].details == "Waiting for Alex to approve in PuppyOne: bash rm a.md"
    here = render(
        waiting,
        reply_id="rep",
        owner="Alex",
        asker="Mia",
        open_url="u",
        pacing=SLACK,
        now=NOW,
        approvals=True,
    ).message
    # Approve / Deny are in the Stop message; the step keeps its command.
    assert (here.steps[0].details, here.approval) == ("rm a.md", ("rep", "c1"))
    denied = show(run("running", tools=[call("c1", "bash", "rejected", command="rm a.md")]), SLACK)
    assert (denied.message.steps[0].status, denied.message.steps[0].details) == (
        "error",
        "Denied by Alex.",
    )


def test_an_ended_run_closes_every_step_and_counts_them():
    tools = [call("c1", "read", "completed", path="a.md"), call("c2", "bash", "executing")]
    done = show(run("succeeded", tools=tools), pacing=SLACK).message
    assert done.final and done.steps_title == "2 steps"
    assert [s.status for s in done.steps] == ["complete", "complete"]
    stopped = show(run("stopped", tools=tools), pacing=SLACK).message
    assert [s.status for s in stopped.steps] == ["complete", "error"]
    one = show(run("failed", tools=tools[:1]), pacing=SLACK).message
    assert one.steps_title == "1 step"


def test_windows_repo_paths_strip_and_format_identically_to_linux():
    from src.platform.chat_apps.relay import changed_files
    from src.platform.sandbox.platforms import guest_platform

    win = guest_platform("windows")
    win_run = run(
        "succeeded",
        tools=[
            call("c1", "ls", "completed", path=r"C:\workspace\repo"),
            call("c2", "ls", "completed", path=r"C:\workspace\repo\Learn more\\"),
            call("c3", "find", "completed", pattern="*.md", path=r"c:\workspace\repo\Context"),
            call("c4", "read", "completed", path=r"C:\workspace\repo\notes.md"),
            call("c5", "write", "completed", path=r"C:\workspace\repo\src\app.py"),
            call("c6", "edit", "completed", path="c:/workspace/repo/README.md"),
        ],
    )
    win_run["binding"] = {"platform": "windows", "provider": "docker"}
    assert changed_files(win_run, platform=win) == ["README.md", "src/app.py"]
    assert changed_files(win_run) == ["README.md", "src/app.py"]

    rendered = show(win_run, pacing=SLACK).message
    assert [(s.title, s.details) for s in rendered.steps] == [
        ("Look through the project", ""),
        ("Look in Learn more", ""),
        ("Find *.md", "Context"),
        ("Read notes.md", ""),
        ("Write app.py", ""),
        ("Edit README.md", ""),
    ]
    assert "README.md, src/app.py" in rendered.text
