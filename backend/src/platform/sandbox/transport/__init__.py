"""Computer transport layer: control channels and raw byte streams.

The transport for a computer is chosen from its provider adapter's declared
``capabilities.transport``. Only kinds in ``IMPLEMENTED_TRANSPORTS`` can be used;
a reserved kind fails fast with ``TransportUnavailable`` instead of silently
falling back to the provider exec channel.
"""

from __future__ import annotations

from typing import Any

from ..port import (
    TRANSPORT_PROVIDER_EXEC,
    TRANSPORT_REVERSE_TUNNEL,
    provider_capabilities,
)
from .port import IMPLEMENTED_TRANSPORTS, ComputerTransport, TransportUnavailable
from .provider_exec import ProviderExecTransport
from .reverse_tunnel import (
    TUNNEL_CREDENTIAL_FILE_ENV,
    ReverseTunnelTransport,
    prepare_reverse_tunnel_boot,
)
from .tunnel_auth import (
    ALLOWED_LIVE_WORKBENCH_STATES,
    BOOT_TOKEN_TTL_SECONDS,
    RECONNECT_TOKEN_TTL_SECONDS,
    TOKEN_PURPOSE_BOOT,
    TOKEN_PURPOSE_RECONNECT,
    TOKEN_PURPOSE_SESSION,
    ComputerTunnelClaims,
    TunnelCredentialError,
    computer_tunnel_connect_url,
    consume_boot_token,
    default_workbench_validator,
    issue_computer_tunnel_token,
    revoke_computer_credentials,
    verify_computer_tunnel_token,
)
from .tunnel_gateway import (
    ComputerTunnelGateway,
    get_computer_tunnel_gateway,
    set_computer_tunnel_gateway,
)
from .tunnel_routing import publish_computer_revocation


def transport_kind(provider: Any) -> str:
    """Transport kind declared by ``provider``'s capabilities (fakes default to provider_exec)."""
    return provider_capabilities(provider).transport


def computer_transport(provider: Any) -> ComputerTransport:
    """Return the ``ComputerTransport`` declared by ``provider``'s capabilities."""
    if isinstance(provider, (ProviderExecTransport, ReverseTunnelTransport)):
        return provider
    kind = transport_kind(provider)
    if kind == TRANSPORT_PROVIDER_EXEC:
        return ProviderExecTransport(provider)
    if kind == TRANSPORT_REVERSE_TUNNEL:
        return ReverseTunnelTransport(provider)
    name = getattr(provider, "name", type(provider).__name__)
    if kind in IMPLEMENTED_TRANSPORTS:  # pragma: no cover - defensive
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
    "ALLOWED_LIVE_WORKBENCH_STATES",
    "BOOT_TOKEN_TTL_SECONDS",
    "IMPLEMENTED_TRANSPORTS",
    "RECONNECT_TOKEN_TTL_SECONDS",
    "TOKEN_PURPOSE_BOOT",
    "TOKEN_PURPOSE_RECONNECT",
    "TOKEN_PURPOSE_SESSION",
    "TUNNEL_CREDENTIAL_FILE_ENV",
    "ComputerTransport",
    "ComputerTunnelClaims",
    "ComputerTunnelGateway",
    "ProviderExecTransport",
    "ReverseTunnelTransport",
    "TransportUnavailable",
    "TunnelCredentialError",
    "computer_transport",
    "computer_tunnel_connect_url",
    "consume_boot_token",
    "default_workbench_validator",
    "get_computer_tunnel_gateway",
    "host_transport",
    "issue_computer_tunnel_token",
    "prepare_reverse_tunnel_boot",
    "publish_computer_revocation",
    "revoke_computer_credentials",
    "set_computer_tunnel_gateway",
    "transport_kind",
    "verify_computer_tunnel_token",
]
