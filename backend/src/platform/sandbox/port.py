"""Provider boundary for sandbox lifecycle and a framed, full-duplex channel.

A provider owns SDK/process handles; it never owns a Run, authorizes a Project,
selects Git refs, or interprets Loop messages. The host carries channel state.
Provider credentials stay in this layer and never enter the sandbox environment.
"""

import asyncio
import codecs
import json
from collections.abc import Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, Literal, Protocol, runtime_checkable

from .platforms import LINUX

SEND_TIMEOUT = 15

# Provider accounts that may own a resource known only by its id. "runtime" is the
# Cloud Agent/Workspace account; "legacy_scope" owns retired Scope Sandbox machines.
RESOURCE_POOLS = frozenset({"runtime", "legacy_scope"})

# Registered compute provider adapters (single source of truth shared by catalog & registry).
REGISTERED_PROVIDERS: dict[str, tuple[str, str]] = {
    "docker": (".providers.docker", "DockerRuntimeProvider"),
    "e2b": (".providers.e2b", "E2BRuntimeProvider"),
    "fly": (".providers.fly", "FlyRuntimeProvider"),
    "sprites_v1": (".providers.sprites_v1", "SpritesV1Provider"),
    "sprites_v2": (".providers.sprites_v2", "SpritesV2Provider"),
}

# Persisted database & wire constants owned exclusively inside sandbox/.
# Existing rows store collaboration_mode = 'fly_host_export' and mount receipts
# carry provider wire transport names; business modules never spell these literals.
HOST_EXPORT_COLLABORATION_MODE = "fly_host_export"
SINGLE_HOST_COLLAB_ERROR_CODE = "agent_collaboration_mode_requires_sprites_v2"

HostExportTransportKind = Literal["none", "private_network", "provider_service"]

# How control frames and byte streams reach a running computer (see ``sandbox/transport``).
# ``provider_exec`` rides the provider's own exec/SSH/WebSocket channel; ``reverse_tunnel``
# is a reserved slot where the computer dials out to the backend (not implemented yet).
TransportKind = Literal["provider_exec", "reverse_tunnel"]
TRANSPORT_PROVIDER_EXEC: TransportKind = "provider_exec"
TRANSPORT_REVERSE_TUNNEL: TransportKind = "reverse_tunnel"
HOST_EXPORT_TRANSPORT_NONE: HostExportTransportKind = "none"
HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK: HostExportTransportKind = "private_network"
HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE: HostExportTransportKind = "provider_service"

_HOST_EXPORT_WIRE_BY_KIND: Mapping[str, str] = {
    HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK: "fly_6pn",
    HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE: "sprites_internal",
}
_HOST_EXPORT_KIND_BY_WIRE: Mapping[str, HostExportTransportKind] = {
    "fly_6pn": HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
    "sprites_internal": HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
}


def host_export_transport_wire(kind: str | None) -> str | None:
    """Translate abstract ``host_export_transport`` capability to persisted wire string."""
    if not kind:
        return None
    return _HOST_EXPORT_WIRE_BY_KIND.get(kind)


def host_export_transport_kind(wire: str | None) -> HostExportTransportKind:
    """Translate persisted wire transport string back to abstract capability kind."""
    if not wire:
        return HOST_EXPORT_TRANSPORT_NONE
    if wire in _HOST_EXPORT_WIRE_BY_KIND:
        return wire  # type: ignore[return-value]
    return _HOST_EXPORT_KIND_BY_WIRE.get(wire, HOST_EXPORT_TRANSPORT_NONE)


def is_host_export_mode(mode: str | None) -> bool:
    """True when ``mode`` is the persisted Tier 2 host-export collaboration mode."""
    return mode == HOST_EXPORT_COLLABORATION_MODE


def is_host_export_row(row: Any) -> bool:
    """True when ``row`` is an isolated Agent workbench mounted onto a Project Host."""
    return bool(
        isinstance(row, Mapping)
        and row.get("collaboration_mode") == HOST_EXPORT_COLLABORATION_MODE
        and row.get("host_workbench_id")
    )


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
    streams: frozenset[str] = frozenset()
    # Multi-platform / multi-provider capabilities (platforms-and-providers.md §4.6).
    platforms: frozenset[str] = frozenset({"linux"})
    topology: Literal["single_host", "host_and_agents"] = "host_and_agents"
    host_export_transport: HostExportTransportKind = "none"
    billing_unit: Literal["second", "day"] = "second"
    pause_keeps_memory: bool = False
    auto_sleep: bool = False
    keep_awake: Literal["none", "api", "in_machine"] = "none"
    custom_images: bool = True
    provisioning_hooks: bool = False
    in_place_upgrade: bool = False
    transport: TransportKind = TRANSPORT_PROVIDER_EXEC


def resource_identity(resource: dict) -> str:
    # Task IDs and publication/control receipts are not compute identity.
    return json.dumps(
        {
            key: resource.get(key)
            for key in (
                "provider",
                "target_id",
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


# In-machine relay per streamable service on the Linux guest platform (the layout
# every current provider image ships). Other OS families use
# ``guest_platform(family).stream_command(service)``.
STREAM_COMMANDS = LINUX.stream_commands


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


class Compute(Protocol):
    name: str
    capabilities: RuntimeCapabilities

    def validate(self, artifact: str, resource: dict | None = None) -> None: ...
    def artifact(self, image: str) -> str: ...
    async def preflight(self, artifact: str) -> None: ...
    def initialize(self, host: Any) -> None: ...
    async def allocate(self, host: Any) -> None: ...
    async def attach(self, host: Any) -> None: ...
    async def resume(self, host: Any) -> None: ...
    async def pause(self, host: Any) -> None: ...
    async def aclose(self) -> None: ...
    async def resolve(self, resource: dict) -> list[dict]: ...
    async def cleanup(self, resource: dict) -> None: ...
    async def pause_resource(self, host: Any) -> RuntimeTransition: ...
    # Owner deleted: destroy every compute resource and the disk of one
    # workspace generation. Idempotent; never used for a live owner.
    async def destroy_workspace(self, resource: dict) -> None: ...
    # Identity-only operations for owners that hold just a resource id
    # (Project deletion, legacy retirement). Both are idempotent.
    async def destroy_resource(self, resource_id: str, *, pool: str = "runtime") -> None: ...
    async def resource_absent(self, resource_id: str, *, pool: str = "runtime") -> bool: ...


class ProviderConnection(Protocol):
    """Native channels used by ProviderExecTransport."""

    async def open_channel(self, host: Any) -> None: ...
    async def open_service(self, host: Any, service: str) -> None: ...
    # Byte stream to a service named in ``capabilities.streams``; others raise ValueError.
    async def open_stream(self, host: Any, service: str) -> RuntimeStream: ...
    async def send(self, host: Any, data: str, *, timeout: float) -> None: ...
    async def disconnect(self, host: Any) -> None: ...
    async def close_channel(self, host: Any) -> None: ...
    async def connect_task(
        self, host: Any, resource: dict, connection: RuntimeConnection | None
    ) -> None: ...
    async def running_connection(self, host: Any) -> RuntimeConnection: ...
    async def prepare_connection(self, host: Any) -> RuntimeConnection: ...


class ReplaceCompute(Protocol):
    # Compute is replaceable; the disk is the workspace. ``recreate`` starts new
    # compute on the same disk of ``host.resource`` (already marked
    # ``allocation_pending``) or raises WorkspaceDiskLost when the disk is gone.
    async def recreate(self, host: Any) -> None: ...


class Lease(Protocol):
    async def renew(self, host: Any) -> None: ...


class Snapshots(Protocol):
    def bind_recovery(self, host: Any) -> None: ...
    def restore_directory(self, recovery: dict | None) -> str | None: ...
    async def snapshot(self, host: Any) -> dict: ...


class RuntimeProvider(Compute, ProviderConnection, ReplaceCompute, Lease, Snapshots, Protocol):
    """Compatibility facade. Capability checks still gate optional operations."""


@runtime_checkable
class ProvisioningHooks(Protocol):
    """Optional in-machine provisioning hooks for providers without prebuilt custom images."""

    async def run_layers(
        self,
        host: Any,
        argv: Sequence[str],
        *,
        stdin: str | bytes | None = None,
        timeout: float = 120.0,
    ) -> str: ...

    def install_network(self, host: Any, domains: Sequence[str] = ()) -> Any: ...

    async def is_desktop_installed(self, host: Any) -> bool: ...

    async def ensure_desktop_installed(self, host: Any) -> bool: ...

    async def ensure_npm_installed(self, host: Any) -> bool: ...


@runtime_checkable
class HostExportHooks(Protocol):
    """Optional provider-managed cross-machine host-export endpoint & grant hooks."""

    def host_export_endpoint(self, host_resource: dict[str, Any]) -> dict[str, Any]: ...

    async def ensure_host_export_grant(
        self,
        agent_workbench_id: str,
        agent_resource: dict[str, Any],
        host_resource: dict[str, Any],
    ) -> str: ...

    async def revoke_host_export_grant(self, grant_id: str | None) -> None: ...


@runtime_checkable
class InPlaceUpgradeHooks(Protocol):
    """Optional in-place compute replacement preserving the persistent workspace disk."""

    async def replace_compute(self, host: Any) -> None: ...


@runtime_checkable
class ReverseTunnelBootHooks(Protocol):
    """Optional boot-credential hook for providers using ``transport="reverse_tunnel"``.

    At computer allocation/boot, the provider injects ONLY the short-lived per-computer
    tunnel credential and gateway URL (never provider API keys) into the machine's boot
    environment or cloud-init/user-data payload.
    """

    def prepare_tunnel_boot(
        self,
        host: Any,
        *,
        connect_url: str,
        token: str,
        workbench_id: str,
        generation: str,
    ) -> Mapping[str, str]: ...


def provider_capabilities(
    provider: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> RuntimeCapabilities:
    """Resolve ``RuntimeCapabilities`` for a provider instance/class and optional resource.

    Multi-generation providers (such as Sprites v1 vs v2) implement
    ``capabilities_for(binding=..., resource=...)`` so capabilities always follow
    the persisted resource rather than active deployment defaults.

    Method-presence inference below is used *only* when ``provider`` declares neither
    ``capabilities_for`` nor ``capabilities`` (i.e. lightweight unit-test fakes); it
    never overrides a declared ``RuntimeCapabilities`` on any registered adapter.
    """
    if provider is None:
        return RuntimeCapabilities(recovery_backend=None)
    resolver = getattr(provider, "capabilities_for", None)
    if callable(resolver):
        return resolver(binding=binding, resource=resource)
    declared = getattr(provider, "capabilities", None)
    if isinstance(declared, RuntimeCapabilities):
        return declared
    # Fallback strictly for undeclared unit-test fakes (e.g. SimpleNamespace).
    has_provisioning = any(
        callable(getattr(provider, attr, None))
        for attr in (
            "run_layers",
            "is_desktop_installed",
            "ensure_desktop_installed",
            "ensure_npm_installed",
        )
    )
    if callable(getattr(provider, "ensure_host_export_grant", None)):
        export_transport: HostExportTransportKind = HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE
    elif callable(getattr(provider, "host_export_endpoint", None)):
        export_transport = HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK
    else:
        export_transport = HOST_EXPORT_TRANSPORT_NONE
    return RuntimeCapabilities(
        recovery_backend=None,
        host_export_transport=export_transport,
        custom_images=not has_provisioning,
        provisioning_hooks=has_provisioning,
        in_place_upgrade=callable(getattr(provider, "replace_compute", None)),
    )


def supports_provisioning_layers(
    runtime: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    if runtime is None:
        return False
    caps = provider_capabilities(runtime, binding=binding, resource=resource)
    return caps.provisioning_hooks and callable(getattr(runtime, "run_layers", None))


def supports_on_demand_desktop(
    runtime: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    if runtime is None:
        return False
    caps = provider_capabilities(runtime, binding=binding, resource=resource)
    return caps.provisioning_hooks and not caps.custom_images


async def is_desktop_installed_for(
    runtime: Any,
    host: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool | None:
    """Return on-demand desktop readiness when supported, or ``None`` if not applicable."""
    if not supports_on_demand_desktop(runtime, binding=binding, resource=resource):
        return None
    fn = getattr(runtime, "is_desktop_installed", None)
    if not callable(fn):
        return None
    return bool(await fn(host))


async def ensure_desktop_installed_for(
    runtime: Any,
    host: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    """Ensure on-demand desktop runtime is installed when supported by the provider."""
    if not supports_on_demand_desktop(runtime, binding=binding, resource=resource):
        return False
    fn = getattr(runtime, "ensure_desktop_installed", None)
    if not callable(fn):
        return False
    return bool(await fn(host))


async def ensure_npm_installed_for(
    runtime: Any,
    host: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    """Ensure npm shims are installed before BYO CLI install when supported by the provider."""
    if not supports_npm_bootstrap(runtime, binding=binding, resource=resource):
        return False
    fn = getattr(runtime, "ensure_npm_installed", None)
    if not callable(fn):
        return False
    return bool(await fn(host))


def supports_npm_bootstrap(
    runtime: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    if runtime is None:
        return False
    caps = provider_capabilities(runtime, binding=binding, resource=resource)
    return caps.provisioning_hooks and callable(getattr(runtime, "ensure_npm_installed", None))


def supports_in_place_upgrade(
    runtime: Any,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> bool:
    if runtime is None:
        return False
    caps = provider_capabilities(runtime, binding=binding, resource=resource)
    return caps.in_place_upgrade and callable(getattr(runtime, "replace_compute", None))


def prepare_tunnel_boot_for(
    runtime: Any,
    host: Any,
    *,
    connect_url: str,
    token: str,
    workbench_id: str,
    generation: str,
) -> Mapping[str, str] | None:
    """Invoke ``ReverseTunnelBootHooks.prepare_tunnel_boot`` when implemented by ``runtime``."""
    if runtime is None:
        return None
    fn = getattr(runtime, "prepare_tunnel_boot", None)
    if not callable(fn):
        return None
    return fn(
        host,
        connect_url=connect_url,
        token=token,
        workbench_id=workbench_id,
        generation=generation,
    )


def host_export_endpoint_for(
    runtime: Any,
    host_resource: dict[str, Any],
    *,
    binding: Mapping[str, Any] | None = None,
) -> dict[str, Any] | None:
    if runtime is None:
        return None
    fn = getattr(runtime, "host_export_endpoint", None)
    if not callable(fn):
        return None
    return fn(host_resource)


async def ensure_host_export_grant_for(
    runtime: Any,
    agent_workbench_id: str,
    agent_resource: dict[str, Any],
    host_resource: dict[str, Any],
    *,
    binding: Mapping[str, Any] | None = None,
) -> str | None:
    if runtime is None:
        return None
    fn = getattr(runtime, "ensure_host_export_grant", None)
    if not callable(fn):
        return None
    return await fn(agent_workbench_id, agent_resource, host_resource)


async def revoke_host_export_grant_for(
    runtime: Any,
    grant_id: str | None,
    *,
    binding: Mapping[str, Any] | None = None,
    resource: Mapping[str, Any] | None = None,
) -> None:
    if runtime is None or not grant_id:
        return
    fn = getattr(runtime, "revoke_host_export_grant", None)
    if callable(fn):
        await fn(grant_id)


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
