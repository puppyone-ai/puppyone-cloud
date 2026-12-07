# Agent Compute CLI Catalog (`catalog.json`)

`catalog.json` is the **single source of truth** for on-demand BYO CLI installations inside Personal Agent VMs: Claude Code, Codex and GitHub Copilot. Each user signs in once per Cloud Computer; the key stays in that VM's `/home/node`.

## How each CLI signs in

| CLI | Shape | How |
| --- | --- | --- |
| Codex | device code (or browser loopback) | `codex login --device-auth` prints a URL and a one-time code. |
| Claude Code | browser loopback | `claude auth login` prints only a manual link and hands the link that returns on its own to `$BROWSER`. `loginOpensBrowser: true` points `$BROWSER` at a capture script (`login.mjs`); the desktop opens that link and relays the `localhost:<port>` redirect back. |
| GitHub Copilot | device code | `copilot login --device-code`. Its token lands in `~/.copilot/config.json` (no keychain in the VM). Sign-in state comes from its ACP server: `session/new` answers -32000 "Authentication required" until signed in (`acp-probe.mjs`). |

Every CLI process (control actions and `execd`) gets `agent-env.mjs`'s environment, which among other things sets `COPILOT_AUTO_UPDATE=false` so Copilot runs the pinned version instead of builds it downloads itself.

CLIs are **never** preinstalled in the container image (`backend/agent-worker/Dockerfile`). Instead, each user's Personal Agent VM downloads the exact pinned `<package>@<version>` tarball, verifies its `sha512` SRI digest against `integrity`, installs into `/home/node/.local`, and writes an installation receipt to `/home/node/.local/share/puppyone/agents/<cli>.json`.

## How to Upgrade a CLI Version

1. Query the npm registry for the target version and its `dist.integrity` (SHA-512 SRI hash):
   ```bash
   node -e '
   const pkg = "@openai/codex";
   const ver = "0.174.0"; // or "latest"
   const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/${ver}`);
   const data = await res.json();
   console.log({ version: data.version, integrity: data.dist.integrity });
   '
   ```
2. Update `version`, `integrity`, and `updatedAt` for that agent in `backend/agent-worker/agent-compute/catalog.json`.
   - Do **not** hardcode the version anywhere else in code or tests.
   - Do **not** add configuration files (such as `.claude.json` or `settings.json`) to `credentialPaths`. Copilot's `config.json` is listed because its token lives there.
3. Run the verification suites:
   ```bash
   cd backend/agent-worker && node --test agent-host.test.mjs execd.test.mjs agent-compute/tests/*.test.mjs
   cd backend && pytest tests/platform/agent_compute tests/platform/workspace/unit/test_personal_byo_agent_vm.py tests/platform/workspace/unit/test_personal_agent_exec.py
   ```
4. Merge the PR and release the updated worker image/bundle.
   - The next time a user selects that CLI on an existing Cloud Computer, the status check sees `installed_version !== wanted_version` (`needs_update: true`) and reinstalls the new pinned version in the background.
   - User credentials in `/home/node/.claude`, `/home/node/.codex` and `/home/node/.copilot` are **never touched** during upgrades, so users do **not** need to sign in again.

## How to Roll Back a CLI Version

1. Revert `version` and `integrity` in `backend/agent-worker/agent-compute/catalog.json` to the previous known-good commit (e.g., `git checkout <prev-sha> -- backend/agent-worker/agent-compute/catalog.json`).
2. Re-run the tests above and deploy.
3. Existing Personal Agent VMs with the newer version will detect `installed_version !== wanted_version` and automatically downgrade back to the catalog-pinned version without touching any credential files.
