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
| `reverse_tunnel` | Reserved slot; `computer_transport()` raises `TransportUnavailable` | The provider has no usable long-lived exec channel (for example AWS EC2 Windows), so the computer dials out |

`computer_transport(provider)` reads the declared kind; there is no silent fallback. `IMPLEMENTED_TRANSPORTS` in `port.py` lists usable kinds, and the provider contract test (`tests/platform/sandbox/unit/test_provider_contract.py`) refuses an adapter that sells computers over a kind outside that set.

## Future Reverse-Tunnel Transport (Stage E — Interface Specification Only)

Not implemented yet. To implement it: add `reverse_tunnel.py` with a `ComputerTransport`, add `"reverse_tunnel"` to `IMPLEMENTED_TRANSPORTS`, and return it from `computer_transport()`. When Stage E adds Windows / macOS providers whose native exec channels differ or do not support interactive multiplexing:

1. A future `ReverseTunnelTransport` (`kind = "reverse_tunnel"`) will implement `ComputerTransport` over the existing Device Gateway (`src.platform.hosts`).
2. Each Cloud Computer connects outbound using a short-lived per-computer credential issued by the Control Plane (provider credentials never enter the computer).
3. Idle tunnels disconnect automatically without mutating provider compute state.
4. Business callers (`ControlChannel`, `workspace/screen/`, `agent_compute/exec_bridge.py`) will require zero code changes because they already speak `ComputerTransport`.
