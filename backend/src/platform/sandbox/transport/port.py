"""Transport interface for talking to in-computer processes (control channels & byte streams).

Separates *how bytes reach a running Cloud Computer* from *how a provider manages
compute lifecycle* (allocate/pause/resume/destroy).

Active implementation:
- ``ProviderExecTransport`` (``provider_exec``): wraps the existing provider-managed
  exec/SSH/WebSocket transport on ``RuntimeProvider``.

Reserved slot (Stage E, NOT implemented): a provider whose adapter declares
``capabilities.transport == "reverse_tunnel"`` is refused with ``TransportUnavailable``
until ``transport/reverse_tunnel.py`` exists and is listed in ``IMPLEMENTED_TRANSPORTS``.
- Reverse-tunnel transport (``reverse_tunnel``) over the existing Device Gateway
  (``src.platform.hosts``): the Cloud Computer connects outbound with a per-computer
  short-lived credential, closes when idle, and carries the exact same newline-delimited
  JSON control protocol and raw byte streams across Linux, Windows, and macOS without
  requiring provider-specific exec channels.
"""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable

from ..port import (
    TRANSPORT_PROVIDER_EXEC,
    TRANSPORT_REVERSE_TUNNEL,
    RuntimeStream,
    TransportKind,
)

# Transport kinds with a working implementation in this package.
IMPLEMENTED_TRANSPORTS: frozenset[TransportKind] = frozenset(
    {TRANSPORT_PROVIDER_EXEC, TRANSPORT_REVERSE_TUNNEL}
)


class TransportUnavailable(RuntimeError):
    """Raised when a provider declares a transport kind that is only reserved."""


@runtime_checkable
class ComputerTransport(Protocol):
    """Contract for control-channel and byte-stream communication with a Cloud Computer."""

    kind: str

    async def open_channel(self, host: Any) -> None:
        """Open a framed full-duplex control channel to the computer."""
        ...

    async def open_service(self, host: Any, service: str) -> None:
        """Open a long-lived framed service channel (such as ``files``)."""
        ...

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        """Deliver one serialized control frame to the open channel."""
        ...

    async def disconnect(self, host: Any) -> None:
        """Detach active output readers without pausing or stopping the computer."""
        ...

    async def close_channel(self, host: Any) -> None:
        """Close the control channel cleanly without mutating provider compute."""
        ...

    async def open_stream(self, host: Any, service: str) -> RuntimeStream:
        """Open an authenticated raw byte stream (``screen``, ``screen_signal``, ``agent_exec``)."""
        ...

    async def aclose(self) -> None:
        """Release transport-local client handles; never mutate provider compute."""
        ...
