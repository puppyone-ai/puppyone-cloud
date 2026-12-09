"""Reverse-tunnel transport: implements `ComputerTransport` over outbound Cloud Computer sockets.

Allows providers without usable long-lived exec channels to carry the exact same
NDJSON control protocol (`WorkbenchChannel`, `PiWorker`, `WorkbenchTask`,
`WorkspaceShell`), `files` service, and raw byte streams (`screen`, `screen_signal`,
`agent_exec`) with zero business-layer changes.
"""

from __future__ import annotations

import asyncio
import codecs
import json
from collections.abc import Mapping, Sequence
from contextlib import suppress
from typing import Any

from src.config import settings

from ..errors import WorkerDisconnected
from ..platforms import guest_platform_for
from ..port import (
    TRANSPORT_REVERSE_TUNNEL,
    RuntimeStream,
    prepare_tunnel_boot_for,
    provider_capabilities,
)
from .tunnel_auth import (
    BOOT_TOKEN_TTL_SECONDS,
    TOKEN_PURPOSE_BOOT,
    computer_tunnel_connect_url,
    issue_computer_tunnel_token,
)
from .tunnel_gateway import ComputerTunnelGateway, MultiplexedStream, get_computer_tunnel_gateway
from .tunnel_routing import MAX_FORWARDED_MESSAGE, SECRET_HEADER, internal_gateway_ws_url

TUNNEL_CREDENTIAL_FILE_ENV = "PUPPYONE_TUNNEL_CREDENTIAL_FILE"


class _ForwardedTunnelStream:
    """Client handle to `/internal/computers/tunnel/stream` when running in an API/agent worker."""

    def __init__(self, ws: Any):
        self._ws = ws
        self._closed = False
        self._leftover = b""

    async def read(self, limit: int = 65536) -> bytes:
        from websockets.exceptions import ConnectionClosed

        if self._leftover:
            chunk, self._leftover = self._leftover[:limit], self._leftover[limit:]
            return chunk
        if self._closed:
            return b""
        try:
            msg = await self._ws.recv()
        except ConnectionClosed:
            self._closed = True
            return b""
        data = msg if isinstance(msg, bytes) else msg.encode("utf-8")
        if len(data) > limit:
            self._leftover = data[limit:]
            return data[:limit]
        return data

    async def write(self, data: bytes) -> None:
        if self._closed:
            raise ConnectionError("Forwarded reverse-tunnel stream is closed")
        await self._ws.send(data)

    async def close(self) -> None:
        if not self._closed:
            self._closed = True
            with suppress(Exception):
                await self._ws.close()


class _StreamReaderAdapter:
    """Adapts a `MultiplexedStream` / `_ForwardedTunnelStream` to `RuntimeStream`'s reader interface."""

    def __init__(self, stream: MultiplexedStream | _ForwardedTunnelStream):
        self._stream = stream

    async def read(self, limit: int = 65536) -> bytes:
        return await self._stream.read(limit)


class _StreamWriterAdapter:
    """Adapts a `MultiplexedStream` / `_ForwardedTunnelStream` to `RuntimeStream`'s writer interface."""

    def __init__(self, stream: MultiplexedStream | _ForwardedTunnelStream):
        self._stream = stream
        self._pending: list[bytes] = []

    def write(self, data: bytes) -> None:
        self._pending.append(bytes(data))

    async def drain(self) -> None:
        if not self._pending:
            return
        payload = b"".join(self._pending)
        self._pending.clear()
        await self._stream.write(payload)


def _host_identity(host: Any) -> tuple[str, str]:
    resource = getattr(host, "resource", None) or {}
    workbench_id = (
        getattr(host, "workbench_id", None)
        or resource.get("workbench_id")
        or resource.get("resource_id")
    )
    generation = (
        getattr(host, "generation", None)
        or getattr(host, "workbench_generation", None)
        or resource.get("workbench_generation")
        or resource.get("session_id")
    )
    if not workbench_id or not generation:
        raise ValueError("Reverse-tunnel host requires workbench_id and generation")
    return str(workbench_id), str(generation)


def _control_argv(host: Any) -> list[str]:
    attached = getattr(host, "attached", False)
    if attached and callable(getattr(host, "attached_control_command", None)):
        return list(host.attached_control_command())
    if callable(getattr(host, "control_command", None)):
        return list(host.control_command())
    raise ValueError("Reverse-tunnel host does not define control_command()")


def _stream_argv(host: Any, service: str) -> list[str]:
    platform = getattr(host, "guest_platform", None)
    if platform is None:
        platform = guest_platform_for(
            getattr(host, "binding", None), getattr(host, "resource", None)
        )
    return list(platform.stream_command(service))


def _platform_for_host(
    host: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
):
    platform = getattr(host, "guest_platform", None)
    if platform is not None:
        return platform
    return guest_platform_for(
        binding if binding is not None else getattr(host, "binding", None),
        resource if resource is not None else getattr(host, "resource", None),
    )


def prepare_reverse_tunnel_boot(
    runtime: Any,
    host: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
    ttl_seconds: int = BOOT_TOKEN_TTL_SECONDS,
) -> dict[str, str] | None:
    """Mint a boot tunnel credential and hand boot parameters to a ``reverse_tunnel`` adapter.

    Called by workspace computer-start flows (``allocate`` / ``resume`` / ``recreate`` /
    ``replace_compute``) before invoking the provider adapter. Strictly a no-op (returns
    ``None``) for ``provider_exec`` adapters.

    The minted boot credential uses ``purpose="boot"`` with a 900-second TTL so slow
    cold-start VMs (e.g. Windows boot + clean runtime bootstrap) can dial in safely; on
    first connect the gateway immediately delivers a 300-second rotating ``session``
    credential plus a generation-bound ``reconnect`` credential in the ``ready`` frame.
    ``PUPPYONE_TUNNEL_CREDENTIAL_FILE`` is ALWAYS populated by this shared helper from
    ``GuestPlatform.tunnel_credential_file`` (never left to individual providers) so the
    in-machine client persists its reconnect credential inside a root/SYSTEM-only path
    and survives client process crashes, service restarts, and VM reboots. Boot
    parameters live ONLY in transient in-memory ``host.tunnel_boot_env`` and are never
    written to ``host.resource``, persisted to the database, or logged.
    """
    if runtime is None:
        return None
    caps = provider_capabilities(runtime, binding=binding, resource=resource)
    if caps.transport != TRANSPORT_REVERSE_TUNNEL:
        return None
    workbench_id, generation = _host_identity(host)
    platform = _platform_for_host(host, binding=binding, resource=resource)
    credential_file = (platform.tunnel_credential_file or "").strip()
    if not credential_file:
        raise RuntimeError(
            f"Guest platform {platform.family!r} does not define tunnel_credential_file"
        )
    connect_url = computer_tunnel_connect_url()
    token, _ = issue_computer_tunnel_token(
        workbench_id,
        generation,
        ttl_seconds=ttl_seconds,
        purpose=TOKEN_PURPOSE_BOOT,
    )
    boot_env = prepare_tunnel_boot_for(
        runtime,
        host,
        connect_url=connect_url,
        token=token,
        workbench_id=workbench_id,
        generation=generation,
    )
    if boot_env is None:
        provider_name = getattr(runtime, "name", type(runtime).__name__)
        raise RuntimeError(
            f"Provider {provider_name!r} declares transport='reverse_tunnel' "
            "but does not implement ReverseTunnelBootHooks.prepare_tunnel_boot()"
        )
    prepared = {str(k): str(v) for k, v in boot_env.items()}
    # Mandatory shared setting: every reverse-tunnel computer gets its OS-owned
    # root/SYSTEM-only credential file path regardless of provider adapter.
    prepared[TUNNEL_CREDENTIAL_FILE_ENV] = credential_file
    host.tunnel_boot_env = prepared
    return prepared


class ReverseTunnelTransport:
    """``ComputerTransport`` delivering control channels & byte streams over outbound computer WS."""

    kind = "reverse_tunnel"

    def __init__(
        self,
        provider: Any = None,
        *,
        gateway: ComputerTunnelGateway | None = None,
        connect_timeout: float = 15.0,
        open_timeout: float = 15.0,
    ):
        self._provider = provider
        self._gateway = gateway
        self._connect_timeout = float(connect_timeout)
        self._open_timeout = float(open_timeout)

    @property
    def provider(self) -> Any:
        return self._provider

    async def _open_raw(
        self,
        host: Any,
        *,
        kind: str,
        command: Sequence[str],
        service: str | None = None,
    ) -> MultiplexedStream | _ForwardedTunnelStream:
        workbench_id, generation = _host_identity(host)

        # In-process gateway (explicit injection, device_gateway role, dev/test).
        if self._gateway is not None or not (settings.HOST_GATEWAY_INTERNAL_URL or "").strip():
            gw = self._gateway or get_computer_tunnel_gateway()
            return await gw.open_stream(
                workbench_id,
                generation,
                kind=kind,
                command=command,
                service=service,
                connect_timeout=self._connect_timeout,
                open_timeout=self._open_timeout,
            )

        # Multi-instance forwarding from API / agent_worker to single device_gateway process.
        import websockets

        url = internal_gateway_ws_url("/internal/computers/tunnel/stream")
        ws = await websockets.connect(
            url,
            additional_headers={SECRET_HEADER: settings.HOST_GATEWAY_INTERNAL_SECRET},
            max_size=MAX_FORWARDED_MESSAGE,
            open_timeout=10,
            ping_interval=None,
            proxy=None,
        )
        try:
            await ws.send(
                json.dumps(
                    {
                        "workbench_id": workbench_id,
                        "generation": generation,
                        "kind": kind,
                        "service": service,
                        "command": [str(arg) for arg in command],
                        "connect_timeout": self._connect_timeout,
                        "open_timeout": self._open_timeout,
                    }
                )
            )
            raw_reply = await asyncio.wait_for(
                ws.recv(), self._connect_timeout + self._open_timeout
            )
            reply = json.loads(
                raw_reply if isinstance(raw_reply, str) else raw_reply.decode("utf-8")
            )
            if reply.get("type") != "ready":
                raise WorkerDisconnected(
                    f"Reverse tunnel stream rejected: {reply.get('error', 'unknown')}"
                )
            return _ForwardedTunnelStream(ws)
        except Exception:
            with suppress(Exception):
                await ws.close()
            raise

    def _start_reader(self, host: Any, stream: MultiplexedStream | _ForwardedTunnelStream) -> None:
        async def _pump() -> None:
            decoder = codecs.getincrementaldecoder("utf-8")()
            try:
                while True:
                    chunk = await stream.read(65536)
                    if not chunk:
                        break
                    text = decoder.decode(chunk)
                    if text:
                        await host._output(text)
                tail = decoder.decode(b"", final=True)
                if tail:
                    await host._output(tail)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                with suppress(Exception):
                    await host.queue.put({"type": "failed", "error": type(exc).__name__})
            finally:
                await host._disconnected()

        host.process = None
        host.stderr_reader = None
        host.reader = asyncio.create_task(_pump())

    async def open_channel(self, host: Any) -> None:
        stream = await self._open_raw(host, kind="channel", command=_control_argv(host))
        host.handle = stream
        self._start_reader(host, stream)

    async def open_service(self, host: Any, service: str) -> None:
        if service != "files":
            raise ValueError(f"Unsupported workspace service: {service}")
        stream = await self._open_raw(
            host, kind="service", command=_control_argv(host), service=service
        )
        host.handle = stream
        self._start_reader(host, stream)

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        stream = getattr(host, "handle", None)
        if stream is None:
            raise WorkerDisconnected("Reverse-tunnel control channel is not open")
        try:
            async with asyncio.timeout(timeout):
                await stream.write(data.encode("utf-8"))
        except TimeoutError as exc:
            raise WorkerDisconnected("Reverse-tunnel input timed out") from exc
        except ConnectionError as exc:
            raise WorkerDisconnected("Reverse-tunnel channel closed") from exc

    async def disconnect(self, host: Any) -> None:
        stream = getattr(host, "handle", None)
        host.handle = None
        if stream is not None:
            with suppress(Exception):
                await stream.close()

    async def close_channel(self, host: Any) -> None:
        await self.disconnect(host)
        host.connection = None

    async def open_stream(self, host: Any, service: str) -> RuntimeStream:
        argv = _stream_argv(host, service)
        stream = await self._open_raw(host, kind="stream", command=argv, service=service)
        return RuntimeStream(
            _StreamReaderAdapter(stream),
            _StreamWriterAdapter(stream),
            stream.close,
        )

    async def aclose(self) -> None:
        closer = getattr(self._provider, "aclose", None)
        if callable(closer):
            await closer()
