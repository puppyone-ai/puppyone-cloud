"""Provider boundary for sandbox lifecycle and a framed, full-duplex channel.

A provider owns SDK/process handles; it never owns a Run, authorizes a Project,
selects Git refs, or interprets Loop messages. The host carries channel state.
Provider credentials stay in this layer and never enter the sandbox environment.
"""

import asyncio
import codecs
import json
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, Protocol

SEND_TIMEOUT = 15

# Provider accounts that may own a resource known only by its id. "runtime" is the
# Cloud Agent/Workspace account; "legacy_scope" owns retired Scope Sandbox machines.
RESOURCE_POOLS = frozenset({"runtime", "legacy_scope"})


@dataclass(frozen=True)
class RuntimeCapabilities:
    recovery_backend: str | None
    shared_workspace: bool = True
    native_files: bool = True
    file_retention: str = "provider-snapshot"
    preserves_processes: bool = True
    files_require_compute: bool = True
    connection_preparation: bool = False
    # In-machine byte services this provider can stream (see ``open_stream``).
    streams: frozenset = frozenset()


def resource_identity(resource: dict) -> str:
    # Task IDs and publication/control receipts are not compute identity.
    return json.dumps(
        {
            key: resource.get(key)
            for key in (
                "provider",
                "resource_id",
                "project_id",
                "workbench_id",
                "workbench_generation",
                "app",
                "cluster",
                "image_id",
                "template",
                "volume_id",
                "sprites_id",
            )
        },
        sort_keys=True,
    )


@dataclass(frozen=True)
class RuntimeConnection:
    """An inspected resource, never a sentinel asking the caller to reconnect."""

    identity: str
    handle: Any = None  # Opaque outside providers.

    def validate(self, resource: dict) -> None:
        if self.identity != resource_identity(resource):
            raise PermissionError("Provider connection resource binding mismatch")


class RuntimeStream:
    """A raw byte stream to one in-machine service over the provider's own
    authenticated transport. It never exposes a network listener; closing it
    ends only this stream, never the service or the machine."""

    def __init__(self, reader, writer, closer):
        self._reader, self._writer, self._closer = reader, writer, closer
        self._closed = False

    async def read(self, limit: int = 65536) -> bytes:
        return await self._reader.read(limit)

    async def write(self, data: bytes) -> None:
        self._writer.write(data)
        await self._writer.drain()

    async def close(self) -> None:
        if not self._closed:
            self._closed = True
            await self._closer()


# In-machine relay per streamable service; the image ships these scripts.
STREAM_COMMANDS = {
    "screen": ["node", "/opt/puppyone-agent/desktop-relay.mjs"],
    "screen_signal": ["node", "/opt/puppyone-agent/desktop-signal-relay.mjs"],
    "agent_exec": ["node", "/opt/puppyone-agent/exec-relay.mjs"],
}


@dataclass(frozen=True)
class RuntimeTransition:
    identity: str
    files_retained: bool
    processes_retained: bool

    def receipt(self, resource: dict) -> dict:
        if self.identity != resource_identity(resource) or not self.files_retained:
            raise RuntimeError("Workspace preservation was not confirmed")
        return {
            "files_retained": self.files_retained,
            "processes_retained": self.processes_retained,
        }


class RuntimeProvider(Protocol):
    name: str
    capabilities: RuntimeCapabilities

    def validate(self, artifact: str, resource: dict | None = None) -> None: ...
    def artifact(self, image: str) -> str: ...
    async def preflight(self, artifact: str) -> None: ...
    def initialize(self, host: Any) -> None: ...
    def bind_recovery(self, host: Any) -> None: ...
    def restore_directory(self, recovery: dict | None) -> str | None: ...
    async def allocate(self, host: Any) -> None: ...
    async def attach(self, host: Any) -> None: ...
    async def resume(self, host: Any) -> None: ...
    async def pause(self, host: Any) -> None: ...
    async def open_channel(self, host: Any) -> None: ...
    async def open_service(self, host: Any, service: str) -> None: ...
    # Byte stream to a service named in ``capabilities.streams``; others raise ValueError.
    async def open_stream(self, host: Any, service: str) -> RuntimeStream: ...
    async def send(self, host: Any, data: str, *, timeout: float) -> None: ...
    async def disconnect(self, host: Any) -> None: ...
    async def close_channel(self, host: Any) -> None: ...
    async def aclose(self) -> None: ...
    async def renew(self, host: Any) -> None: ...
    async def snapshot(self, host: Any) -> dict: ...
    async def resolve(self, resource: dict) -> list[dict]: ...
    async def cleanup(self, resource: dict) -> None: ...
    async def connect_task(
        self, host: Any, resource: dict, connection: RuntimeConnection | None
    ) -> None: ...
    async def running_connection(self, host: Any) -> RuntimeConnection: ...
    async def prepare_connection(self, host: Any) -> RuntimeConnection: ...
    async def pause_resource(self, host: Any) -> RuntimeTransition: ...
    # Compute is replaceable; the disk is the workspace. ``recreate`` starts new
    # compute on the same disk of ``host.resource`` (already marked
    # ``allocation_pending``) or raises WorkspaceDiskLost when the disk is gone.
    async def recreate(self, host: Any) -> None: ...
    # Owner deleted: destroy every compute resource and the disk of one
    # workspace generation. Idempotent; never used for a live owner.
    async def destroy_workspace(self, resource: dict) -> None: ...
    # Identity-only operations for owners that hold just a resource id
    # (Project deletion, legacy retirement). Both are idempotent.
    async def destroy_resource(self, resource_id: str, *, pool: str = "runtime") -> None: ...
    async def resource_absent(self, resource_id: str, *, pool: str = "runtime") -> bool: ...


async def close_process(host):
    """Close only a transport process; never mutate provider resources."""
    process = host.process
    if process:
        if process.stdin:
            process.stdin.close()
        try:
            async with asyncio.timeout(5):
                await process.wait()
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.terminate()
            try:
                async with asyncio.timeout(2):
                    await process.wait()
            except TimeoutError:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()


def read_process(host):
    async def read():
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            while chunk := (await host.process.stdout.read(65536)):
                await host._output(decoder.decode(chunk))
            await host._output(decoder.decode(b"", final=True))
            await host._disconnected()
        except Exception as exc:
            await host.queue.put({"type": "failed", "error": type(exc).__name__})
            await host._disconnected()

    async def drain_stderr():
        while await host.process.stderr.read(65536):
            pass

    host.reader = asyncio.create_task(read())
    host.stderr_reader = asyncio.create_task(drain_stderr())
