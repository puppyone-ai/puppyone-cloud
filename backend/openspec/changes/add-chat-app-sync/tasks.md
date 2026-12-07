## 1. Specification & Schema
- [x] 1.1 Write OpenSpec proposal, design, tasks, and chat-apps delta spec
- [x] 1.2 Add expand migration `supabase/migrations/20261208020000_expand_chat_app_sync.sql`

## 2. Gateway Sync & Thread Controls
- [x] 2.1 Add pure `src/platform/chat_apps/sync.py` (forwarding rules, echo check, attribution)
- [x] 2.2 Update `src/platform/chat_apps/relay.py` with ADE attribution header and control notices
- [x] 2.3 Update `src/platform/chat_apps/dispatch.py` with `unsync`, `!aside`, `mute`, `unmute`, and muted thread drop
- [x] 2.4 Update `src/platform/chat_apps/gateway.py` reply loop (`sync_runs`) and control actions

## 3. Desktop API & Contracts
- [x] 3.1 Add `GET /sessions` and `PATCH /sessions/{session_id}/sync` in `router.py`, `service.py`, `schemas.py`
- [x] 3.2 Register routes in `src/platform/authorization/manifest.py` and update `tests/architecture/chat_apps_contract_delta.json`

## 4. Verification
- [x] 4.1 Add unit tests (`tests/platform/chat_apps/unit/test_sync.py`)
- [x] 4.2 Add native PostgreSQL 17 tests (`tests/platform/chat_apps/native/test_sync.py`)
- [x] 4.3 Run `pytest tests/platform/chat_apps tests/architecture` and `lint-imports`
