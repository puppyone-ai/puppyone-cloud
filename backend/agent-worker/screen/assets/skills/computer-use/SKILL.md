---
name: computer-use
description: Observe and operate this Cloud Computer's live X11 desktop (DISPLAY=:1) and Chromium browser using the pre-started cua-driver pure CLI (no MCP) and puppyone-desktop fallback.
---

# Cloud Computer Desktop (Computer Use)

This sandbox runs its own live X11 XFCE desktop on `DISPLAY=:1` (default `1024x768`) that the user can watch in real time, with `cua-driver serve` managed alongside the virtual display.

> Always call `cua-driver` directly via shell (`cua-driver call ...`). Do **not** register or launch `cua-driver mcp`.
> Pass the same `"session":"agent"` in every call. An `element_token` or browser `ref` works only in the session that read it, so without it the next call always fails.

## On-Demand Desktop Preparation

On a freshly created or newly woken Cloud Computer, the first `cua-driver` or `puppyone-desktop` command may automatically prepare or start the virtual desktop before executing:
- If the command exits with `"still being prepared"` (exit code `75`), wait briefly or work on other steps first, then run the same command again.
- If the command reports `"not enabled"` (exit code `77`), tell the user that Cloud Computer desktop is not enabled for this project; do not keep retrying.
- If setup reports a failure, tell the user and do not retry immediately.

## Primary Workflow (`cua-driver` Pure CLI — Accessibility & CDP First)

1. **Discover windows & inspect tools on demand**:
   ```sh
   cua-driver call list_windows '{"session":"agent"}'
   cua-driver call list_apps '{"session":"agent"}'
   cua-driver describe <tool_name>
   cua-driver call --text get_guide '{"session":"agent","topic":"overview"}'
   ```
2. **Observe via accessibility tree or browser DOM (prefer over blind pixel clicks)**:
   - Native / XFCE / desktop apps (compact Markdown AT-SPI tree + `element_token`):
     ```sh
     cua-driver call get_window_state '{"session":"agent","pid":<pid>,"window_id":<window_id>}' --screenshot-out-file /tmp/puppyone-window.png
     ```
   - Chromium web pages (Chromium listens on loopback CDP `127.0.0.1:9222`):
     ```sh
     cua-driver call start_session '{"session":"agent"}'
     cua-driver call browser_prepare '{"pid":<pid>,"window_id":<window_id>,"session":"agent","strategy":{"kind":"existing_profile"}}'
     cua-driver call get_browser_state '{"pid":<pid>,"window_id":<window_id>,"session":"agent"}'
     cua-driver call get_browser_state '{"target_id":"<target_id>","tab_id":"<tab_id>","snapshot_format":"semantic_v2","session":"agent"}'
     ```
   - Full desktop visual snapshot when needed:
     ```sh
     cua-driver call get_desktop_state '{"session":"agent"}' --screenshot-out-file /tmp/puppyone-screen.png
     ```
3. **Act semantically (use `element_token` / browser `ref` before coordinates; batch with `run_steps`)**:
   ```sh
   cua-driver call click '{"session":"agent","pid":<pid>,"element_token":"<token>"}'
   cua-driver call type_text '{"session":"agent","pid":<pid>,"text":"hello"}'
   cua-driver call browser_navigate '{"target_id":"<id>","tab_id":"<tab>","url":"https://example.com","session":"agent"}'
   cua-driver call browser_click '{"target_id":"<id>","tab_id":"<tab>","ref":"<ref>","delivery_mode":"foreground","session":"agent"}'
   cua-driver call browser_type '{"target_id":"<id>","tab_id":"<tab>","ref":"<ref>","text":"hello","session":"agent"}'
   ```
4. **Verify after acting**: re-run `get_window_state` / `get_browser_state` / `verify_state` (never reuse stale `element_token` or `p<snap>:<idx>` refs after navigation or modal changes).

## Lightweight Fallback (`puppyone-desktop` CLI)

If `cua-driver` is unavailable or you need quick detached browser launch / raw X11 actions:
- **Open web pages detached** (never run `chromium` in the foreground, or your command will block):
  ```sh
  puppyone-desktop open "https://example.com"
  ```
- **Observe & act**:
  - `puppyone-desktop screenshot` (writes `/tmp/puppyone-screen.png` and prints width/height)
  - `puppyone-desktop click <x> <y>` (add `--double` or `--right` as needed)
  - `puppyone-desktop type "hello world"` (automatically uses `xclip` clipboard paste for CJK/Unicode text)
  - `puppyone-desktop key Return` / `puppyone-desktop key ctrl+l`
  - `puppyone-desktop scroll <x> <y> down 4`
  - `puppyone-desktop drag <x1> <y1> <x2> <y2>`
  - `puppyone-desktop status`

Raw tools (`scrot`, `xdotool`, `xclip`, `puppyone-chromium`) also work directly because `DISPLAY=:1` is already exported in your environment.
