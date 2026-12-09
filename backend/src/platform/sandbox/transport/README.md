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

1. Workspace start flows (`allocate`, `resume`, `recreate`, `replace_compute`) call `prepare_reverse_tunnel_boot(...)` for any adapter declaring `capabilities.transport == "reverse_tunnel"`: minting a 900s `purpose="boot"` HMAC-signed credential (`p1ct1.*`) bound to `(workbench_id, generation)` and handing it to the adapter's `prepare_tunnel_boot(...)` via transient `host.tunnel_boot_env` (provider credentials never enter the computer; credentials are never persisted or logged).
2. On outbound connect to `/api/v1/computers/tunnel/connect`, the production gateway validates `(workbench_id, generation)` live against `cloud_workbenches` (row present, `owner_deleted_at IS NULL`, matching `generation`, state not retired/deleted/destroyed/cleanup_pending) and immediately exchanges the 900s boot token for a 300s rotating `purpose="session"` credential in the `ready` frame. Both `heartbeat` and `renew_token` re-run live validation.
3. Computer deletion, retirement, disk loss, or generation changes call `publish_computer_revocation(...)`, immediately fencing credentials and closing active sockets (`4004`).
4. Idle tunnels disconnect cleanly (`4008`) without mutating provider compute state.
5. Business callers (`ControlChannel`, `workspace/screen/`, `agent_compute/exec_bridge.py`) require zero code changes because they already speak `ComputerTransport`.
