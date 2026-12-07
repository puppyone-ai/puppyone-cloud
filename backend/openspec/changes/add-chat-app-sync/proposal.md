# Change: Bidirectional thread sync and session origin metadata for ADE Chat Apps

## Why
Phase 0 wired ADE View to the existing `chat_apps` gateway so a Slack or Telegram thread creates a project-visible Cloud Agent session that opens directly in ADE. However, turns submitted in ADE on that session currently stay invisible in the IM thread, and ADE has no API to know which Cloud sessions came from a chat, which turns were asked by IM users, or whether sync is enabled.

## What Changes
- Additive expand migration (`20261208020000_expand_chat_app_sync.sql`):
  - Add `synced boolean not null default true`, `muted boolean not null default false`, and `synced_at timestamptz not null default clock_timestamp()` to `public.chat_app_threads`.
  - Add unique partial index on `public.chat_app_replies (run_id) WHERE run_id IS NOT NULL` to guarantee at most one reply row per Run (no echo / no duplicate sync).
  - Add `sync_runs` action to `chat_app_gateway_command` to discover new ADE-originated runs on synced threads (created at or after `synced_at`, never backfilling history, zero triggers on `agent_runs`) and insert `chat_app_replies` rows with `payload = '{"origin":"ade"}'`.
  - Extend `thread` action in `chat_app_gateway_command` to update `synced` / `muted` flags and advance `synced_at` when binding a new session or re-enabling sync.
  - Add `list_sessions` and `set_sync` actions to `chat_app_command`.
- Pure sync module `src/platform/chat_apps/sync.py` for forwarding predicates, echo detection, and speaker attribution (`"<sender_name> (in PuppyOne)"`).
- Update `relay.py` to prepend ADE speaker attribution on ADE-originated replies and add notices for `unsync`, `mute`, and `unmute`.
- Update `dispatch.py` with control words `unsync`, `!aside`, `mute`, and `unmute`, plus muted-thread filtering.
- Update `gateway.py` reply loop to call `sync_runs` before claiming replies, and handle `unsync` / `mute` / `unmute` decisions.
- Add two Desktop routes under `/api/v1/projects/{project_id}/chat-apps`:
  - `GET /sessions` (`AGENT_READ`) — list chat-origin sessions (with platform, sync/mute state) and IM-originated run attributions.
  - `PATCH /sessions/{session_id}/sync` (`AGENT_MANAGE`) — toggle bidirectional sync for a linked session.
- Register both routes in `src/platform/authorization/manifest.py` and update `tests/architecture/chat_apps_contract_delta.json`.

## Not in Scope
- Core runtime modules (`src/platform/agent`, `src/platform/workspace`, `agent-worker`) are unchanged.
- No database triggers on `agent_runs`.
- Local sessions and Claude Code / Codex sessions never enter IM.
- Pushing an ADE-created session to an IM channel (v1 syncs only sessions created from IM threads).

## Impact
- Database phase: Expand only. Existing columns, queries, and old migrations are untouched.
- Dependency direction remains strictly `chat_apps -> agent`.
