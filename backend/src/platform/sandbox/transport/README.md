# Computer Transport Layer (`sandbox/transport/`)

`sandbox/transport/` defines the `ComputerTransport` boundary for talking to processes inside a running Cloud Computer:

- **Control channels** (`open_channel`, `open_service`, `send`, `disconnect`, `close_channel`): newline-delimited JSON frames used by `ControlChannel`, `WorkbenchChannel`, `PiWorker`, `WorkbenchTask`, and `WorkspaceShell`.
- **Byte streams** (`open_stream`): raw authenticated byte streams used by `workspace/screen/` (`screen`, `screen_signal`) and `agent_compute/exec_bridge.py` (`agent_exec`).

## Current Implementation

- `ProviderExecTransport` (`provider_exec.py`): wraps the existing provider-specific exec/SSH/WebSocket channels on `RuntimeProvider` (`open_channel`, `open_service`, `send`, `disconnect`, `close_channel`, `running_connection`, `open_stream`, `aclose`). Runtime behavior is identical to calling the provider directly.

## Choosing a Transport

Each provider adapter declares `capabilities.transport` (`TransportKind` in `sandbox/port.py`):

| Kind | Status | Used when |
| --- | --- | --- |
| `provider_exec` | Implemented (`provider_exec.py`); default | The provider offers its own exec/SSH/WebSocket channel |
| `reverse_tunnel` | Implemented (`reverse_tunnel.py`) | The provider has no usable long-lived exec channel (for example AWS EC2 Windows), so the computer dials out |

`computer_transport(provider)` reads the declared kind; there is no silent fallback. `IMPLEMENTED_TRANSPORTS` in `port.py` lists usable kinds, and the provider contract test (`tests/platform/sandbox/unit/test_provider_contract.py`) refuses an adapter that sells computers over a kind outside that set.

## Reverse-Tunnel Transport (`reverse_tunnel.py`)

`ReverseTunnelTransport` (`kind = "reverse_tunnel"`) implements `ComputerTransport` over a dedicated Cloud Computer inbound gateway (`tunnel_gateway.py`, `tunnel_auth.py`, `tunnel_routing.py`, `tunnel_router.py`) composed into `device_gateway` (`src.composition.device_gateway`) without touching `platform/hosts` tables, routes, or protocols:

1. Workspace start flows (`allocate`, `resume`, `recreate`, `replace_compute`) call `prepare_reverse_tunnel_boot(...)` for any adapter declaring `capabilities.transport == "reverse_tunnel"`: minting a single-use 900s `purpose="boot"` HMAC-signed credential (`p1ct1.*`) bound to `(workbench_id, generation)`, handing it to the adapter's `prepare_tunnel_boot(...)`, and unconditionally injecting `PUPPYONE_TUNNEL_CREDENTIAL_FILE` from `GuestPlatform.tunnel_credential_file` (Linux `/run/puppyone-workbench/tunnel/reconnect.cred`; Windows `C:\ProgramData\PuppyOne\run\tunnel\reconnect.cred`; macOS `/Library/Application Support/PuppyOne/run/tunnel/reconnect.cred`) into transient `host.tunnel_boot_env` (provider credentials never enter the computer; boot parameters must be restricted to Admin/SYSTEM/root-only storage; credentials are never persisted to DB or logged).
2. On outbound connect to `/api/v1/computers/tunnel/connect`, the production gateway validates `(workbench_id, generation)` live against `cloud_workbenches` using a strict state whitelist (`allocating`, `resuming`, `running`, `pausing`; `owner_deleted_at IS NULL`; matching `generation`). On first boot connect, it delivers both a 300s rotating `session` token and a generation-bound `reconnect` credential in the `ready` frame, and marks the single-use `boot` token consumed once the connection sends its first `heartbeat` (confirming `ready` receipt and durable credential persistence, avoiding bricking if the socket drops before `ready` arrives; S6). **Scaling note (S7):** `_CONSUMED_BOOT_TOKENS` currently lives in single-instance `device_gateway` process memory; before scaling `device_gateway` to multiple replicas, move the consumed boot-token set to Redis (keyed by `jti` with TTL equal to the remaining boot-token lifetime) so single-use enforcement holds across replicas and restarts.
3. During steady state, `heartbeat` checks process-local revocation fences and only re-queries the DB once per 60s cache window (while `renew_token` checks live every renewal). Validation is tri-state: confirmed invalid -> `4004` (`CLOSE_REVOKED`, permanent client stop); transient DB error during heartbeat/renew -> log warning and keep the live socket open (`token_renew_deferred`), while handshake DB errors still close with `4003` so the client backs off and retries.
4. `reverse-tunnel-client.mjs` atomically persists the `reconnect` credential to `PUPPYONE_TUNNEL_CREDENTIAL_FILE` (write temp file + atomic rename) and verifies OS-enforced permissions before and after rename: POSIX `0700` parent directory and `0600` file (task users UID 20000+ receive `EACCES`); Windows protected NTFS ACL via `icacls.exe` (`/inheritance:r`, granting full control strictly to `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators`) verified via `.NET` SIDs. If secure permissions cannot be guaranteed, the client refuses to write the file and logs a warning without logging any token. On startup, corrupted/unparseable credential files are deleted and ignored, and handshake attempts cycle through `session -> reconnect -> boot` on `4003` before `ready` (so a stale credential after key rotation or expiry never blocks a fresh boot token; the gateway also issues a refreshed `reconnect` credential on every `reconnect` handshake). Thus client/service/VM restarts, signing-secret rotations on resume, and gateway outages longer than the 300s session TTL all recover automatically, while deletion, retirement, pause, retain, disk loss, or generation changes immediately invalidate all credentials (`publish_computer_revocation` + live DB whitelist), kick active sockets (`4004`), and delete the persisted credential file.
5. Idle tunnels disconnect cleanly (`4008`) without mutating provider compute state.
6. Business callers (`ControlChannel`, `workspace/screen/`, `agent_compute/exec_bridge.py`) require zero code changes because they already speak `ComputerTransport`.
