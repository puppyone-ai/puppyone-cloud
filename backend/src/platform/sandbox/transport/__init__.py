"""Computer transport layer: control channels and raw byte streams."""

from __future__ import annotations

from typing import Any

from .port import ComputerTransport
from .provider_exec import ProviderExecTransport


def computer_transport(provider: Any) -> ComputerTransport:
    """Return a ``ComputerTransport`` for ``provider`` (wrapping ``RuntimeProvider`` by default)."""
    if isinstance(provider, ProviderExecTransport):
        return provider
    return ProviderExecTransport(provider)


def host_transport(host: Any) -> ComputerTransport:
    """Resolve the active ``ComputerTransport`` for a channel/bridge host object."""
    existing = getattr(host, "transport", None)
    if existing is not None and isinstance(existing, ComputerTransport):
        return existing
    return computer_transport(host.runtime)


__all__ = [
    "ComputerTransport",
    "ProviderExecTransport",
    "computer_transport",
    "host_transport",
]
