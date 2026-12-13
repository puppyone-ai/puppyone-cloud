# Design: Bidirectional Thread Sync for Chat Apps

Canonical architecture: `artifact/ade-im-pipeline/architecture-v1.1.md` and `puppy-docs:document/puppyone/architecture/09-chat-apps.md`.

## Key Decisions
1. **Gateway-driven discovery (no triggers on `agent_runs`)**:
   - The `chat_gateway` reply loop calls `chat_app_gateway_command('sync_runs', ...)` before claiming replies.
   - `sync_runs` selects `agent_runs` joined with `chat_app_threads` where `t.synced = true`, the conversation is active/enabled/unstopped, `r.created_at >= greatest(t.synced_at, clock_timestamp() - interval '7 days')`, no `chat_app_replies` row exists for `r.id`, no `chat_app_inbox` row references `r.id`, and no in-flight leased inbox event is currently submitting on that conversation.
   - Discovered runs are inserted into `chat_app_replies` with `inbox_id = NULL`, `state = 'active'`, `payload = '{"origin":"ade"}'`, using `ON CONFLICT (run_id) WHERE run_id IS NOT NULL DO NOTHING`.
2. **No historical backfill**:
   - `chat_app_threads.synced_at` is initialized when a session is first bound to a thread and bumped to `clock_timestamp()` whenever `synced` transitions from `false` to `true`.
   - Any turns created before `synced_at` (including turns made while sync was off) are never backfilled into the IM thread.
3. **Echo prevention**:
   - Every IM-originated run receives a `chat_app_replies` row in `finish_inbox` and a `chat_app_inbox.run_id` reference. The unique partial index `chat_app_replies_run_id` ensures a single run can never produce two reply rows or echo back to IM.
4. **Speaker attribution**:
   - ADE-originated replies read `run["sender_name"]` (already enriched by `_agent_run_enrich`) via `AgentService.snapshot` and format the header via pure helpers in `sync.py`.
   - IM-originated runs already store `asker_label` in `chat_app_inbox`, surfaced to ADE via `GET /api/v1/projects/{project_id}/chat-apps/sessions`.
5. **Thread controls**:
   - `unsync` disables `synced` on the thread and replies with a confirmation notice.
   - `!aside` drops the message silently without creating a Run.
   - `mute` / `unmute` toggles `muted` on the thread; while muted, ordinary questions are silently dropped until `unmute`.
