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

1. Workspace start flows (`allocate`, `resume`, `recreate`, `replace_compute`) call `prepare_reverse_tunnel_boot(...)` for any adapter declaring `capabilities.transport == "reverse_tunnel"`: minting a single-use 900s `purpose="boot"` HMAC-signed credential (`p1ct1.*`) bound to `(workbench_id, generation)` and handing it to the adapter's `prepare_tunnel_boot(...)` via transient `host.tunnel_boot_env` (provider credentials never enter the computer; boot parameters must be restricted to Admin/SYSTEM/root-only storage; credentials are never persisted to DB or logged).
2. On outbound connect to `/api/v1/computers/tunnel/connect`, the production gateway validates `(workbench_id, generation)` live against `cloud_workbenches` using a strict state whitelist (`allocating`, `resuming`, `running`, `pausing`; `owner_deleted_at IS NULL`; matching `generation`). On first boot connect, it consumes the single-use `boot` token and delivers both a 300s rotating `session` token and a generation-bound `reconnect` credential in the `ready` frame.
3. During steady state, `heartbeat` checks process-local revocation fences and only re-queries the DB once per 60s cache window (while `renew_token` checks live every renewal). Validation is tri-state: confirmed invalid -> `4004` (`CLOSE_REVOKED`, permanent client stop); transient DB error during heartbeat/renew -> log warning and keep the live socket open (`token_renew_deferred`), while handshake DB errors still close with `4003` so the client backs off and retries.
4. If the tunnel drops longer than the 300s session TTL (for example a 6-minute gateway outage), `reverse-tunnel-client.mjs` automatically re-handshakes using its in-memory generation-bound `reconnect` credential, passes live `cloud_workbenches` validation, and receives a fresh 300s `session` token. Computer deletion, retirement, pause, retain, disk loss, or generation changes immediately invalidate all credentials (`publish_computer_revocation` + live DB whitelist) and kick active sockets (`4004`).
5. Idle tunnels disconnect cleanly (`4008`) without mutating provider compute state.
6. Business callers (`ControlChannel`, `workspace/screen/`, `agent_compute/exec_bridge.py`) require zero code changes because they already speak `ComputerTransport`.
