"""Computer transport layer: control channels and raw byte streams.

The transport for a computer is chosen from its provider adapter's declared
``capabilities.transport``. Only kinds in ``IMPLEMENTED_TRANSPORTS`` can be used;
a reserved kind fails fast with ``TransportUnavailable`` instead of silently
falling back to the provider exec channel.
"""

from __future__ import annotations

from typing import Any

from ..port import TRANSPORT_PROVIDER_EXEC, provider_capabilities
from .port import IMPLEMENTED_TRANSPORTS, ComputerTransport, TransportUnavailable
from .provider_exec import ProviderExecTransport


def transport_kind(provider: Any) -> str:
    """Transport kind declared by ``provider``'s capabilities (fakes default to provider_exec)."""
    return provider_capabilities(provider).transport


def computer_transport(provider: Any) -> ComputerTransport:
    """Return the ``ComputerTransport`` declared by ``provider``'s capabilities."""
    if isinstance(provider, ProviderExecTransport):
        return provider
    kind = transport_kind(provider)
    if kind == TRANSPORT_PROVIDER_EXEC:
        return ProviderExecTransport(provider)
    name = getattr(provider, "name", type(provider).__name__)
    if kind in IMPLEMENTED_TRANSPORTS:  # pragma: no cover - defensive until a 2nd kind lands
        raise TransportUnavailable(f"Transport {kind!r} is implemented but not wired for {name!r}")
    raise TransportUnavailable(
        f"Provider {name!r} declares transport {kind!r}, which is reserved and not implemented"
    )


def host_transport(host: Any) -> ComputerTransport:
    """Resolve the active ``ComputerTransport`` for a channel/bridge host object."""
    existing = getattr(host, "transport", None)
    if existing is not None and isinstance(existing, ComputerTransport):
        return existing
    return computer_transport(host.runtime)


__all__ = [
    "IMPLEMENTED_TRANSPORTS",
    "ComputerTransport",
    "ProviderExecTransport",
    "TransportUnavailable",
    "computer_transport",
    "host_transport",
    "transport_kind",
]
