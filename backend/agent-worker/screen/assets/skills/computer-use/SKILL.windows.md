---
name: computer-use
description: Observe and operate this Windows Cloud Computer's live desktop and Chromium/Edge browser using the cua-driver pure CLI (Windows UI Automation & CDP, no MCP) and puppyone-desktop fallback.
---

# Cloud Computer Desktop (Windows Computer Use)

This Windows Cloud Computer provides a live interactive Windows desktop that the user can watch in real time via WebRTC (`puppyone-stream`), paired with `cua-driver` (Windows UI Automation + Chromium/Edge CDP).

> Always call `cua-driver` directly via PowerShell or shell (`cua-driver call ...`). Do **not** register or launch `cua-driver mcp`.
> Pass the same `"session":"agent"` in every call. An `element_token` or browser `ref` works only in the session that read it, so without it the next call always fails.

## On-Demand Desktop Preparation

On a freshly created or newly woken Windows Cloud Computer, the first `cua-driver` or `puppyone-desktop` command may automatically verify or prepare the desktop layer through the local layers helper (`\\.\pipe\puppyone-layers-helper`) before executing:
- If the command exits with `"still being prepared"` (exit code `75`), wait briefly or work on other steps first, then run the same command again.
- If the command reports `"not enabled"` (exit code `77`), tell the user that Cloud Computer desktop is not enabled for this project; do not keep retrying.
- If setup reports a failure, tell the user and do not retry immediately.

## Primary Workflow (`cua-driver` Pure CLI — Windows UIA & CDP First)

1. **Discover Windows apps & windows**:
   ```powershell
   cua-driver call list_windows '{"session":"agent"}'
   cua-driver call list_apps '{"session":"agent"}'
   cua-driver describe <tool_name>
   cua-driver call --text get_guide '{"session":"agent","topic":"overview"}'
   ```
2. **Observe via Windows UI Automation tree or browser DOM (prefer over blind pixel clicks)**:
   - Native Windows / Win32 / UWP / Electron apps (compact UIA tree + `element_token`):
     ```powershell
     cua-driver call get_window_state '{"session":"agent","pid":<pid>,"window_id":<window_id>}' --screenshot-out-file "$env:TEMP\puppyone-window.png"
     ```
   - Chrome / Microsoft Edge web pages (CDP on loopback `127.0.0.1:9222`):
     ```powershell
     cua-driver call start_session '{"session":"agent"}'
     cua-driver call browser_prepare '{"pid":<pid>,"window_id":<window_id>,"session":"agent","strategy":{"kind":"existing_profile"}}'
     cua-driver call get_browser_state '{"pid":<pid>,"window_id":<window_id>,"session":"agent"}'
     cua-driver call get_browser_state '{"target_id":"<target_id>","tab_id":"<tab_id>","snapshot_format":"semantic_v2","session":"agent"}'
     ```
   - Full Windows desktop screenshot when visual context is needed:
     ```powershell
     cua-driver call get_desktop_state '{"session":"agent"}' --screenshot-out-file "$env:TEMP\puppyone-screen.png"
     ```
3. **Act semantically (use `element_token` / browser `ref` before raw coordinates; batch with `run_steps`)**:
   ```powershell
   cua-driver call click '{"session":"agent","pid":<pid>,"element_token":"<token>"}'
   cua-driver call type_text '{"session":"agent","pid":<pid>,"text":"hello"}'
   cua-driver call press_key '{"session":"agent","key":"Return"}'
   cua-driver call browser_navigate '{"target_id":"<id>","tab_id":"<tab>","url":"https://example.com","session":"agent"}'
   cua-driver call browser_click '{"target_id":"<id>","tab_id":"<tab>","ref":"<ref>","delivery_mode":"foreground","session":"agent"}'
   cua-driver call browser_type '{"target_id":"<id>","tab_id":"<tab>","ref":"<ref>","text":"hello","session":"agent"}'
   ```
4. **Verify after acting**: re-run `get_window_state` / `get_browser_state` / `verify_state` (never reuse stale `element_token` or `p<snap>:<idx>` refs after navigation or modal dialogs).

## Lightweight Fallback (`puppyone-desktop`)

If you need quick detached browser launch or direct desktop actions:
- **Open web pages detached** (never launch a browser in the foreground, or your command will block):
  ```powershell
  puppyone-desktop open "https://example.com"
  ```
- **Observe & act**:
  - `puppyone-desktop screenshot` (writes `%TEMP%\puppyone-screen.png` via `cua-driver`)
  - `puppyone-desktop status`
