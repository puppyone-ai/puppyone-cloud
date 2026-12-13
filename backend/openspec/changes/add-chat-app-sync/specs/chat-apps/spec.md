## ADDED Requirements

### Requirement: ADE turns on a synced thread are forwarded to the chat thread
The system SHALL discover new Cloud Agent runs created in PuppyOne on a synced
chat thread without using triggers on `agent_runs`, and SHALL relay their
progress and final answer to the linked chat thread prefixed with the PuppyOne
speaker's name.

#### Scenario: A user continues a chat-origin session in ADE
- **WHEN** a user submits a Run in PuppyOne on a session linked to a synced thread
- **THEN** the gateway creates one ADE-origin reply row and posts the speaker
  attribution and Agent reply to that thread

#### Scenario: Sync is turned off with unsync or the ADE toggle
- **WHEN** `synced` is set to `false` on a thread and a user submits a new Run in ADE
- **THEN** no reply row is created and nothing is posted to the chat thread

#### Scenario: Re-enabling sync never backfills earlier turns
- **WHEN** a Run occurred while `synced` was `false` and `synced` is later set back to `true`
- **THEN** the older Run is not forwarded; only Runs created after re-enabling are forwarded

### Requirement: IM-originated runs never echo back as ADE turns
The system SHALL guarantee at most one `chat_app_replies` row per `run_id`, so a
Run started from a chat message is never picked up a second time by thread sync.

#### Scenario: A chat question completes
- **WHEN** a user asks a question in Slack and the gateway relays the Run
- **THEN** subsequent `sync_runs` scans create zero additional reply rows for that Run

### Requirement: Thread control words govern sync, muting, and aside remarks
The system SHALL recognize `unsync`, `!aside`, `mute`, and `unmute` in active
chat threads after sender authorization checks.

#### Scenario: An aside remark is dropped silently
- **WHEN** a user mentions the bot with `!aside ...`
- **THEN** no Run is created and no reply is posted

#### Scenario: A muted thread ignores ordinary questions until unmuted
- **WHEN** a user sends `mute`, then asks an ordinary question, then sends `unmute`
- **THEN** the ordinary question while muted is dropped silently, and questions
  after `unmute` run normally

### Requirement: Project members can inspect chat-origin sessions and managers can toggle sync
The system SHALL expose `GET /api/v1/projects/{project_id}/chat-apps/sessions`
(requiring `AGENT_READ`) returning linked session metadata and IM-originated run
attributions, and `PATCH /api/v1/projects/{project_id}/chat-apps/sessions/{session_id}/sync`
(requiring `AGENT_MANAGE`) to update a thread's `synced` state.
