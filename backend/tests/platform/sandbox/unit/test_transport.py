"""Unit tests for the sandbox ComputerTransport boundary and ProviderExecTransport."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.platform.sandbox import (
    ComputerTransport,
    ProviderExecTransport,
    computer_transport,
    host_transport,
)
from src.platform.workspace.execution.control_channel import ControlChannel


def _fake_provider():
    return SimpleNamespace(
        name="sprites_v2",
        artifact=Mock(return_value="img"),
        initialize=Mock(),
        open_channel=AsyncMock(),
        open_service=AsyncMock(),
        send=AsyncMock(),
        disconnect=AsyncMock(),
        close_channel=AsyncMock(),
        running_connection=AsyncMock(return_value="conn-1"),
        open_stream=AsyncMock(return_value="stream-1"),
        aclose=AsyncMock(),
    )


@pytest.mark.asyncio
async def test_provider_exec_transport_implements_protocol_and_forwards_calls():
    prov = _fake_provider()
    transport = computer_transport(prov)
    assert isinstance(transport, ProviderExecTransport)
    assert isinstance(transport, ComputerTransport)
    assert transport.kind == "provider_exec"
    assert computer_transport(transport) is transport

    host = SimpleNamespace(connection=None, runtime=prov)
    await transport.open_channel(host)
    prov.open_channel.assert_awaited_once_with(host)

    await transport.open_service(host, "files")
    prov.open_service.assert_awaited_once_with(host, "files")

    await transport.send(host, '{"type":"ping"}\n', timeout=15)
    prov.send.assert_awaited_once_with(host, '{"type":"ping"}\n', timeout=15)

    stream = await transport.open_stream(host, "screen")
    assert stream == "stream-1"
    assert host.connection == "conn-1"
    prov.running_connection.assert_awaited_once_with(host)
    prov.open_stream.assert_awaited_once_with(host, "screen")

    # A second open_stream reuses the already-resolved host.connection.
    await transport.open_stream(host, "screen_signal")
    prov.running_connection.assert_awaited_once()
    assert prov.open_stream.await_count == 2

    await transport.disconnect(host)
    prov.disconnect.assert_awaited_once_with(host)

    await transport.close_channel(host)
    prov.close_channel.assert_awaited_once_with(host)

    await transport.aclose()
    prov.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_control_channel_and_host_transport_route_through_computer_transport():
    prov = _fake_provider()
    ch = ControlChannel("exec-1", "proj-1", adapter=prov)
    assert isinstance(ch.transport, ProviderExecTransport)
    assert host_transport(ch) is ch.transport

    await ch.send({"type": "ping"})
    prov.send.assert_awaited_once()

    await ch._disconnect_output()
    prov.disconnect.assert_awaited_once_with(ch)

    # Swapping ch.runtime in unit tests automatically updates ch.transport.
    prov2 = _fake_provider()
    ch.runtime = prov2
    await ch.send({"type": "pong"})
    prov2.send.assert_awaited_once()

    # Explicitly injecting a custom ComputerTransport overrides the default wrapper.
    custom = ProviderExecTransport(_fake_provider())
    ch.transport = custom
    assert host_transport(ch) is custom
    await ch.send({"type": "custom"})
    custom.provider.send.assert_awaited_once()


def test_transport_kinds_and_implemented_reverse_tunnel():
    from typing import get_args

    from src.platform.sandbox import (
        ReverseTunnelTransport,
        RuntimeCapabilities,
        TransportUnavailable,
    )
    from src.platform.sandbox.port import TransportKind
    from src.platform.sandbox.transport import IMPLEMENTED_TRANSPORTS, transport_kind

    assert set(get_args(TransportKind)) == {"provider_exec", "reverse_tunnel"}
    assert frozenset({"provider_exec", "reverse_tunnel"}) == IMPLEMENTED_TRANSPORTS
    assert RuntimeCapabilities(recovery_backend=None).transport == "provider_exec"

    # Undeclared fakes and declared provider_exec adapters keep the exec channel.
    assert transport_kind(_fake_provider()) == "provider_exec"
    declared = _fake_provider()
    declared.capabilities = RuntimeCapabilities(recovery_backend=None)
    assert isinstance(computer_transport(declared), ProviderExecTransport)

    # Declared reverse_tunnel adapters resolve to ReverseTunnelTransport.
    tunnel = _fake_provider()
    tunnel.name = "future-windows-cloud"
    tunnel.capabilities = RuntimeCapabilities(recovery_backend=None, transport="reverse_tunnel")
    resolved = computer_transport(tunnel)
    assert isinstance(resolved, ReverseTunnelTransport)
    assert isinstance(resolved, ComputerTransport)
    assert resolved.kind == "reverse_tunnel"

    # Unknown transport kinds still fail fast instead of silently using the exec channel.
    unknown = _fake_provider()
    unknown.name = "unknown-cloud"
    unknown.capabilities = RuntimeCapabilities(recovery_backend=None, transport="mystery")
    with pytest.raises(TransportUnavailable, match="mystery"):
        computer_transport(unknown)


def test_every_registered_provider_resolves_to_an_implemented_transport():
    from src.platform.sandbox import PROVIDERS, provider_class
    from src.platform.sandbox.transport import ReverseTunnelTransport

    for name in PROVIDERS:
        expected = ReverseTunnelTransport if name == "aliyun_ecs" else ProviderExecTransport
        assert isinstance(computer_transport(provider_class(name)()), expected)
