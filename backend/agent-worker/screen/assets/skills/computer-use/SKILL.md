---
name: computer-use
description: Observe and operate this Cloud Computer's live X11 desktop (DISPLAY=:1) and Chromium browser using puppyone-desktop, scrot, and xdotool.
---

# Cloud Computer Desktop (Computer Use)

This machine runs a live X11 XFCE desktop on `DISPLAY=:1` (default `1024x768`) that the user can watch in real time.

## Recommended Workflow
1. **Observe first**: run `puppyone-desktop screenshot` (writes `/tmp/puppyone-screen.png` and prints its width/height), then inspect that image with your file/image reading tool.
2. **Open web pages detached** (never run `chromium` in the foreground, or your command will block):
   ```sh
   puppyone-desktop open "https://example.com"
   ```
3. **Act with coordinates matching the screenshot**:
   - `puppyone-desktop click <x> <y>` (add `--double` or `--right` as needed)
   - `puppyone-desktop type "hello world"`
   - `puppyone-desktop key Return` / `puppyone-desktop key ctrl+l`
   - `puppyone-desktop scroll <x> <y> down 4`
   - `puppyone-desktop drag <x1> <y1> <x2> <y2>`
   - `puppyone-desktop status` (check current geometry & active window)
4. **Verify**: take another screenshot after actions to confirm the UI state.

Raw tools (`scrot`, `xdotool`, `xclip`, `puppyone-chromium`) also work directly because `DISPLAY=:1` is already exported in your environment.
