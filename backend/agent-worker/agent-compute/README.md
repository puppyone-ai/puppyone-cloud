# Agent Compute CLI Catalog (`catalog.json`)

`catalog.json` is the **single source of truth** for pinned BYO CLI packages on Cloud Computers (Claude Code, Codex, and GitHub Copilot).

Each Cloud Computer runs its own `puppyone-host` started with `--cli-manifest /opt/puppyone-agent/agent-compute/catalog.json` (see `layers/host/install.sh`). The Host installs the pinned `<package>@<version>` tarball, verifies its `sha512` SRI digest against `integrity`, installs into `/home/node/.local`, and drives sign-in and turns directly over the Host protocol (ADR-025). Credentials stay inside `/home/node` on that computer.

CLIs are **never** preinstalled in the container image (`backend/agent-worker/Dockerfile`).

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
3. Run the verification suite:
   ```bash
   cd backend && pytest tests/platform/agent_compute
   ```
4. Merge and release the updated worker image/bundle.
   - The Host reads the updated manifest on the computer and upgrades the CLI into `/home/node/.local` without touching user credentials in `/home/node/.claude`, `/home/node/.codex`, or `/home/node/.copilot`.

## How to Roll Back a CLI Version

1. Revert `version` and `integrity` in `backend/agent-worker/agent-compute/catalog.json` to the previous known-good commit (e.g., `git checkout <prev-sha> -- backend/agent-worker/agent-compute/catalog.json`).
2. Re-run `pytest tests/platform/agent_compute` and release.
