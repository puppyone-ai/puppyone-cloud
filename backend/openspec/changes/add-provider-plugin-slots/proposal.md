# Change: Reserve provider plug-in slots (guest platform, transport choice, contract test)

## Why
After Stages A–D, adding a provider still needs more than an adapter for any OS family other than Linux: in-machine runtime paths (`node /opt/puppyone-agent/*.mjs`) are hardcoded in five shared modules, `computer_transport()` always uses the provider exec channel, provisioning layers only know `install.sh`/`check.sh`, and the catalog would let an offering on Windows be enabled before any Windows guest runtime exists. The goal is that a future Windows provider (Daytona, AWS, Orgo, …) is one adapter folder plus one offerings JSON, because everything Windows-wide is built once outside providers.

## What Changes
- Add `backend/src/platform/sandbox/platforms/` (`GuestPlatform`, `linux.py` available, `windows.py` and `macos.py` reserved, `guest_platform_for(binding)`); route `WorkbenchChannel`, `WorkspaceShell`, `PiWorker`, `WorkbenchTask` and `STREAM_COMMANDS` through it with byte-identical Linux argv.
- Add `RuntimeCapabilities.transport` (`provider_exec` default, `reverse_tunnel` reserved); `computer_transport()` selects by capability and raises `TransportUnavailable` for unimplemented kinds.
- Provisioning layers ship the scripts of every platform they declare (`install.ps1`/`check.ps1` on Windows); hashes cover declared platforms only, so `versions.lock.json` is unchanged. Python loader and `lock.mjs` share the table.
- Catalog rule 9: an enabled offering must be on an `available` guest platform.
- Provider contract test over every registered adapter, architecture test keeping in-machine runtime paths in `sandbox/platforms/` and `sandbox/providers/`, and `sandbox/providers/README.md` checklist.

## Impact
- Affected spec: `agent-chat`
- Affected code: `backend/src/platform/sandbox/{platforms/,port.py,__init__.py,transport/,provisioning/layers.py,catalog/loader.py,placement/policy.py,providers/README.md}`, `backend/src/platform/workspace/execution/{control_channel,pi_worker,shell,workbench_host,workbench_task}.py`, `backend/src/platform/agent/runtime/control/shared_tasks.py`, `backend/agent-worker/layers/lock.mjs`, tests, `docs/architecture/20-multi-platform-computers.md`.
- Zero runtime behaviour change for Linux computers; no schema migration, no Railway variable, no change to existing bindings or worker layer hashes.
- Non-goals: reverse-tunnel implementation, Windows/macOS guest runtime, any Windows provider adapter, Fly archival.
