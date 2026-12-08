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

1. Each Cloud Computer connects outbound to `/api/v1/computers/tunnel/connect` using a short-lived per-computer HMAC-signed credential (`p1ct1.*`) bound to `(workbench_id, generation)` and renewed over the live tunnel (provider credentials never enter the computer; credentials are never logged).
2. Computer deletion or generation changes immediately invalidate old credentials and close active sockets.
3. Idle tunnels disconnect cleanly (`4008`) without mutating provider compute state.
4. Business callers (`ControlChannel`, `workspace/screen/`, `agent_compute/exec_bridge.py`) require zero code changes because they already speak `ComputerTransport`.
