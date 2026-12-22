"""Provider-exec transport: delegates control channels and byte streams to RuntimeProvider."""

from __future__ import annotations

from typing import Any

from ..port import ProviderConnection, RuntimeStream


class ProviderExecTransport:
    """``ComputerTransport`` backed by the active provider's exec/SSH/WS channel methods."""

    kind = "provider_exec"

    def __init__(self, provider: ProviderConnection):
        self._provider = provider

    @property
    def provider(self) -> ProviderConnection:
        return self._provider

    async def open_channel(self, host: Any) -> None:
        await self._provider.open_channel(host)

    async def open_service(self, host: Any, service: str) -> None:
        await self._provider.open_service(host, service)

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        await self._provider.send(host, data, timeout=timeout)

    async def disconnect(self, host: Any) -> None:
        await self._provider.disconnect(host)

    async def close_channel(self, host: Any) -> None:
        await self._provider.close_channel(host)

    async def open_stream(self, host: Any, service: str) -> RuntimeStream:
        if getattr(host, "connection", None) is None and callable(
            getattr(self._provider, "running_connection", None)
        ):
            host.connection = await self._provider.running_connection(host)
        return await self._provider.open_stream(host, service)

    async def aclose(self) -> None:
        closer = getattr(self._provider, "aclose", None)
        if callable(closer):
            await closer()
