# Compute providers (`sandbox/providers/`)

One folder per company that rents us computers. An adapter owns **lifecycle only**:
create, pause, resume, recreate, delete, snapshot, and its own credentials. It never
decides what runs inside the computer or how business code behaves.

A Cloud Computer is answered by three independent slots:

| Question | Slot | Chosen by |
| --- | --- | --- |
| Which company starts and stops it? | `providers/<name>/` (this folder) | `binding.provider`, written by placement |
| Where does our runtime live inside it, and how is it started? | `platforms/<family>.py` | `binding.platform` (legacy rows read as `linux`) |
| How do control frames and byte streams reach it? | `transport/<kind>.py` | the adapter's `capabilities.transport` |

Windows-wide or macOS-wide work (runtime layout, PowerShell layers, computer-use
driver, screen streamer) belongs to the platform slot, never to one provider, so
every provider for that OS family reuses it.

## Add a provider

1. **Adapter.** Create `providers/<name>/` with a class implementing
   `RuntimeProvider` (`sandbox/port.py`). Declare `capabilities = RuntimeCapabilities(...)`
   (and `capabilities_for(binding=..., resource=...)` if one adapter serves several
   generations). Set at least:
   - `platforms`: OS families it can start, e.g. `frozenset({"windows"})`;
   - `transport`: `"provider_exec"` if its exec channel can carry our long-lived
     control channel, otherwise `"reverse_tunnel"`;
   - `streams`, `connection_preparation`, `provisioning_hooks`, `in_place_upgrade`,
     `host_export_transport`, `billing_unit`, `pause_keeps_memory`, `auto_sleep`,
     `keep_awake`, `custom_images`, `topology` as they really are.

   Implement `prepare_connection` only if `connection_preparation` is true and
   `open_stream` only if `streams` is non-empty. Implement the optional hook
   protocols (`ProvisioningHooks`, `HostExportHooks`, `InPlaceUpgradeHooks`,
   `ReverseTunnelBootHooks`) matching the adapter's declared capabilities.
   - For `transport="reverse_tunnel"`, implement `ReverseTunnelBootHooks.prepare_tunnel_boot(host, connect_url=..., token=..., workbench_id=..., generation=...)`
     (enforced by `test_provider_contract.py`). The workspace start lifecycle
     (`WorkbenchChannel.create` -> `allocate`, plus `WorkbenchLifecycle` before
     `resume`, `recreate`, and `replace_compute`) automatically detects
     `capabilities.transport == "reverse_tunnel"`, mints a **single-use**
     per-computer boot credential (`purpose="boot"`, 900s TTL covering slow cold
     boots such as Windows image startup + clean runtime bootstrap), calls
     `prepare_tunnel_boot_for(...)`, and places the returned mapping in transient
     in-memory `host.tunnel_boot_env` (cleared immediately after the provider
     call finishes; never persisted to `host.resource`, DB, or logs).
     - **Security boundary for boot parameters (S4):** Inside
       `allocate`/`resume`/`recreate`, the adapter reads `host.tunnel_boot_env`
       and MUST place those boot parameters **only in Administrator / SYSTEM /
       root-only locations** (for example root-only env, SYSTEM service config,
       or encrypted/Admin-only cloud-init payload), NEVER in world-readable VM
       metadata or files readable by unprivileged task users (`po_t_*`, UID
       `20000+`), and never include provider API keys or log the token.
     - **Single-use boot exchange & long-outage reconnect (N3):** On first
       outbound dial-in to `/api/v1/computers/tunnel/connect`, the gateway
       verifies `(workbench_id, generation)` live against `cloud_workbenches`
       (strictly whitelisting `allocating`, `resuming`, `running`, `pausing`),
       consumes the single-use `boot` token so it cannot be replayed, and issues
       both a 300s rotating `session` token and a generation-bound `reconnect`
       credential in the `ready` frame. `reverse-tunnel-client.mjs` holds the
       `reconnect` credential strictly in memory (or an optional root/SYSTEM-only
       `0600` file), never in vendor metadata or child task environments, so if
       a disconnect outlives the 300s session token (e.g. a 6-minute gateway
       outage), the computer re-handshakes with its `reconnect` credential while
       live `cloud_workbenches` validation immediately invalidates it on delete,
       pause, retain, retire, or generation change.
2. **Register.** Add one line to `REGISTERED_PROVIDERS` in `sandbox/port.py`.
3. **Offerings.** Add `catalog/offerings/<name>.json`: one row per
   `<os_version>/<arch>` with image source, regions, billing and `status`.
   No capabilities in JSON.
4. **Placement.** List the provider under its OS family in `catalog/placement.json`.
5. **Prove it.** `uv run pytest tests/platform/sandbox/unit/test_provider_contract.py`
   must pass. It checks the methods, the capabilities for every bindable
   generation, the hooks, and that every enabled offering is on an available
   platform reachable over an implemented transport. Then run a live acceptance
   on a real machine.

Business code (`workspace/`, `agent/`, `access/`, …) needs no change. If it seems
to, the provider is leaking a decision that belongs in capabilities.

## Before the first Windows provider

Steps 1–5 only work once both of these exist; until then the catalog refuses any
enabled Windows offering:

- `platforms/windows.py` set to `available`, which requires the Windows guest
  runtime, PowerShell layers (`install.ps1` / `check.ps1`), the Windows
  computer-use driver and screen path, and repository path mapping in Agent
  tool policy;
- the adapter's transport in `transport.IMPLEMENTED_TRANSPORTS`. A provider
  without a usable exec channel needs `transport/reverse_tunnel.py` first.
