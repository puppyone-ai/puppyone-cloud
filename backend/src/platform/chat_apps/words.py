"""Everything the Agent says in a chat, in each language a chat can speak. Pure.

English is the original of 09-chat-apps.md "What the Agent says". A chat's
``locale`` is set when it is let in (the language Desktop speaks then) and can
be changed in its settings. A chat that is not connected yet speaks English.
"""

from __future__ import annotations

LOCALES = ("en", "zh")

NOTICES: dict[str, dict[str, str]] = {
    "en": {
        "welcome": "I'm in. Mention {mention} to ask. I only read messages that mention me. "
        "Only {name} can ask for now.",
        # Telegram keeps privacy mode on: a plain @mention does not reach a bot that
        # is in the group, so only promise what arrives (replies and /ask@bot).
        "welcome_telegram": "I'm in. Reply to me or send /ask{mention} to ask. "
        "I only read messages meant for me. Only {name} can ask for now.",
        "welcome_dm": "I'm in. Send me a message to ask.",
        # A Slack workspace without the thread-history scopes delivers mentions only.
        "welcome_slack": "I'm in. Mention {mention} to ask, and mention me in the same thread "
        "to continue. I only read messages that mention me. Only {name} can ask for now.",
        # One message says where it works, how to call it, who may, who approves.
        "welcome_slack_card": "Hi all, I'm PuppyOne. I work on the cloud computer of "
        "“{project}” and can read and change its files.\n"
        "• Mention {mention} in this channel to hand me something\n"
        "• {thread_line}\n"
        "• {who}; {name} approves risky changes",
        "thread_line_reply": "Keep talking in the same thread, no need to mention me again",
        "thread_line_mention": "Mention me again in the same thread to continue",
        "who_owner": "Only {name} can ask me",
        "who_members": "Project members can ask me",
        "who_anyone": "Anyone here can ask me",
        "continue_slack": "Mention {mention} in this thread to continue.",
        "continue_slack_reply": "Reply in this thread to continue.",
        "new_thread": "New conversation. Ask away.",
        "only_owner": "Only {name} can ask me here.",
        "only_members": "Only members of this project can ask me here.",
        "outsider": "Only people in {workspace} can ask me.",
        "not_your_stop": "Only {asker} or {name} can stop this.",
        "not_your_stop_one": "Only {name} can stop this.",
        "not_your_approval": "Only {name} can approve this.",
        "approval_gone": "This step was already decided.",
        "stopping": "Stopping…",
        "finished": "Already finished.",
        "queued": "I'll get to this next.",
        "too_many": "Too many waiting. Ask again in a bit.",
        "limit": "Today's limit here is used up. I'll answer again tomorrow.",
        "no_hours": "This space has no Agent hours left. {name} can add more in PuppyOne.",
        "no_credit": "{name} is out of AI credit. Add some in PuppyOne, then ask again.",
        "failed": "Something went wrong on our side. Nothing was changed. Ask again.",
        "paused": "I'm paused here. {name} can turn me back on in PuppyOne.",
        "removed": "I've been removed from this chat.",
        "attachments": "I can only read images (PNG, JPEG, GIF, WebP up to 10 MB) here. "
        "Put other files in the project.",
        "slack_media_scope": "I couldn't read the attached image. Reconnect Slack in "
        "PuppyOne → Agents → chat settings so PuppyOne can access files.",
        "not_connected": "This chat isn't connected to a project yet. "
        "Open PuppyOne → Agents → Add to chat.",
        "stale": "Something went wrong on our side. Nothing was changed. Ask again.",
        "unconfigured": "The agent isn't set up for this project yet. "
        "{name} can set it up in PuppyOne.",
        "no_host": "This cloud computer was created before PuppyOne Host. "
        "{name} can open a new cloud computer in PuppyOne.",
        "host_timeout": "The cloud computer took too long to wake up and connect. "
        "Please try again in a moment.",
        "link_expired": "This link has expired or was already used. "
        "Open PuppyOne → Agents → Add to chat for a new one.",
        "code_expired": "This code has expired or was already used. "
        "Open PuppyOne → Agents → Add to chat for a new one.",
        "already_added": "This chat is already added to PuppyOne.",
        "unsynced": "Sync turned off for this thread. "
        "Messages from PuppyOne won't be posted here.",
        "muted": 'Muted in this thread. Mention me with "unmute" to start again.',
        "unmuted": "Unmuted in this thread. I'm listening again.",
    },
    "zh": {
        "welcome": "我进来了。发 {mention} 加上要做的事就行，我只看 @ 我的消息。"
        "目前只有 {name} 能叫我。",
        "welcome_telegram": "我进来了。回复我，或者发 /ask{mention} 来提问，我只看发给我的消息。"
        "目前只有 {name} 能叫我。",
        "welcome_dm": "我进来了。直接给我发消息就行。",
        "welcome_slack": "我进来了。发 {mention} 加上要做的事；在同一个 thread 里接着说时也要 @ 我。"
        "我只看 @ 我的消息。目前只有 {name} 能叫我。",
        "welcome_slack_card": "大家好，我是 PuppyOne，在「{project}」这台云电脑上干活，"
        "能读写里面的文件。\n"
        "• 在频道里 {mention}，交给我一件事\n"
        "• {thread_line}\n"
        "• {who}；有风险的改动由 {name} 批准",
        "thread_line_reply": "同一个 thread 里接着说，不用再 @",
        "thread_line_mention": "在同一个 thread 里接着说时，再 @ 我一次",
        "who_owner": "只有 {name} 能叫我",
        "who_members": "项目成员都能叫我",
        "who_anyone": "频道里任何人都能叫我",
        "continue_slack": "要接着说，在这个 thread 里 {mention}。",
        "continue_slack_reply": "要接着说，直接在这个 thread 里回复。",
        "new_thread": "开始新对话，说吧。",
        "only_owner": "这里只有 {name} 能叫我。",
        "only_members": "这里只有这个项目的成员能叫我。",
        "outsider": "只有 {workspace} 里的人能叫我。",
        "not_your_stop": "只有 {asker} 或 {name} 能停下它。",
        "not_your_stop_one": "只有 {name} 能停下它。",
        "not_your_approval": "只有 {name} 能同意这一步。",
        "approval_gone": "这一步已经处理过了。",
        "stopping": "正在停下…",
        "finished": "已经做完了。",
        "queued": "收到，做完手上这件就做它。",
        "too_many": "排队的太多了，过一会儿再问。",
        "limit": "今天在这里的额度用完了，明天再回答。",
        "no_hours": "这个空间的 Agent 时长用完了。{name} 可以在 PuppyOne 里加。",
        "no_credit": "{name} 的 AI 额度用完了。在 PuppyOne 里加一点，再来问我。",
        "failed": "我们这边出了问题，什么都没改。请再问一次。",
        "paused": "我在这里暂停了。{name} 可以在 PuppyOne 里重新打开。",
        "removed": "我已经从这个聊天里移除了。",
        "attachments": "这里我只能读图片（PNG、JPEG、GIF、WebP，最大 10 MB）。其他文件请放进项目里。",
        "slack_media_scope": "附的图片我读不到。请在 PuppyOne → Agents → 聊天设置里重新连接 Slack，"
        "让 PuppyOne 能读文件。",
        "not_connected": "这个聊天还没连到项目。打开 PuppyOne → Agents → 放进聊天。",
        "stale": "我们这边出了问题，什么都没改。请再问一次。",
        "unconfigured": "这个项目的 Agent 还没设置好。{name} 可以在 PuppyOne 里设置。",
        "no_host": "这台云电脑没有安装 PuppyOne Host。{name} 可以在 PuppyOne 里新建一台云电脑。",
        "host_timeout": "云电脑唤醒并连接超时，请稍后再试。",
        "link_expired": "这个链接已过期或已用过。在 PuppyOne → Agents → 放进聊天 里重新拿一个。",
        "code_expired": "这个码已过期或已用过。在 PuppyOne → Agents → 放进聊天 里重新拿一个。",
        "already_added": "这个聊天已经加到 PuppyOne 了。",
        "unsynced": "这个 thread 已关闭同步，PuppyOne 里的消息不会再发到这里。",
        "muted": "这个 thread 里我先不说话了。@ 我并说「unmute」就能恢复。",
        "unmuted": "这个 thread 里我恢复了，接着说吧。",
    },
}

#: Progress, endings and button labels of one Run's message.
WORDS: dict[str, dict[str, str]] = {
    "en": {
        "open": "Open in PuppyOne",
        "stop": "Stop",
        "approve": "Approve",
        "deny": "Deny",
        "starting": "Starting up…",
        "reading": "Reading {path}…",
        "editing": "Editing {path}…",
        "running": "Running a command…",
        "working": "Working…",
        "a_file": "a file",
        # Slack's step list: one line per tool call, said the same before and after.
        "step_read": "Read {path}",
        "step_write": "Write {path}",
        "step_edit": "Edit {path}",
        "step_run": "Run a command",
        "step_list": "Look in {path}",
        "step_list_all": "Look through the project",
        "step_search": "Search for {pattern}",
        "step_find": "Find {pattern}",
        "step_tool": "Use {name}",
        "step_more": "{count} more steps",
        "steps_one": "1 step",
        "steps_many": "{count} steps",
        "approve_here": "Waiting for {owner} to approve: {what}",
        "approve_in_app": "Waiting for {owner} to approve in PuppyOne: {what}",
        "denied": "Denied by {owner}.",
        "changed_one": "Changed 1 file",
        "changed_many": "Changed {count} files",
        "changed_so_far": "Changed so far",
        "done": "Done.",
        "approval_expired": "No answer in 30 minutes. Stopped.",
        "stopped": "Stopped.",
        "lost": "I lost track of this one. Check the files in PuppyOne before asking again.",
        "partway": "Something went wrong partway.",
        "done_notice": "Done · {asker}",
        "ended_notice": "Didn't finish · {asker}",
        "in_app": "{speaker} (in PuppyOne)",
        "someone": "Someone",
        "the_owner": "the owner",
        "this_workspace": "this workspace",
        "skipped": "I can only read images (PNG, JPEG, GIF, WebP up to 10 MB) here. "
        "Skipped: {names}. Put other files in the project.",
        "more": " (+{count} more)",
        "extra_images": "Only the first {limit} images were attached "
        "({count} extra image{s} skipped).",
    },
    "zh": {
        "open": "在 PuppyOne 打开",
        "stop": "停下",
        "approve": "同意",
        "deny": "拒绝",
        "starting": "正在启动…",
        "reading": "正在读 {path}…",
        "editing": "正在改 {path}…",
        "running": "正在运行命令…",
        "working": "正在干活…",
        "a_file": "一个文件",
        "step_read": "读 {path}",
        "step_write": "写 {path}",
        "step_edit": "改 {path}",
        "step_run": "运行命令",
        "step_list": "看 {path} 文件夹",
        "step_list_all": "看项目里有什么",
        "step_search": "搜 {pattern}",
        "step_find": "找 {pattern}",
        "step_tool": "用 {name}",
        "step_more": "还有 {count} 步",
        "steps_one": "1 步",
        "steps_many": "{count} 步",
        "approve_here": "需要 {owner} 同意：{what}",
        "approve_in_app": "需要 {owner} 在 PuppyOne 里同意：{what}",
        "denied": "{owner} 拒绝了。",
        "changed_one": "改了 1 个文件",
        "changed_many": "改了 {count} 个文件",
        "changed_so_far": "已经改了",
        "done": "做完了。",
        "approval_expired": "30 分钟没人同意，已停下。",
        "stopped": "已停下。",
        "lost": "这次我没跟上进度。再问之前，先在 PuppyOne 里看一下文件。",
        "partway": "做到一半出错了。",
        "done_notice": "做完了 · {asker}",
        "ended_notice": "没做完 · {asker}",
        "in_app": "{speaker}（在 PuppyOne 里）",
        "someone": "有人",
        "the_owner": "负责人",
        "this_workspace": "这个工作区",
        "skipped": "这里我只能读图片（PNG、JPEG、GIF、WebP，最大 10 MB）。"
        "没读：{names}。其他文件请放进项目里。",
        "more": "（还有 {count} 个）",
        "extra_images": "只附上了前 {limit} 张图片（另外 {count} 张没附上）。",
    },
}


def locale_of(value: str | None) -> str:
    """A chat's language; anything unknown speaks English."""
    return value if value in LOCALES else "en"


def notice_text(code: str, locale: str | None = "en", **values: str) -> str:
    return NOTICES[locale_of(locale)][code].format_map(
        {key: value or "" for key, value in values.items()}
    )


def word(key: str, locale: str | None = "en", **values) -> str:
    text = WORDS[locale_of(locale)][key]
    return text.format(**values) if values else text
