"""Fly Sprites RuntimeProvider orchestration with unified v1/v2 generation router (Level 3).

Composes single-responsibility Level 4 domain modules over the version-isolated
Level 5 API layer (`api/v1.py` for Sprites 1.0, `api/v2.py` for Sprites 2.0).
Existing Fly Machines stay untouched on ``providers/fly``; Sprites 1.0 and
Sprites 2.0 workspaces coexist seamlessly based on each resource's pinned
``api_version`` (``v1`` vs ``v2``). No provider credentials or registry secrets
ever enter a Sprite.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
from collections.abc import Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from typing import Any

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.sandbox.errors import WorkerDisconnected, WorkspaceDiskLost
from src.platform.sandbox.port import (
    HOST_EXPORT_COLLABORATION_MODE,
    RuntimeCapabilities,
    RuntimeConnection,
    RuntimeStream,
    RuntimeTransition,
    resource_identity,
)
from src.platform.sandbox.provisioning import (
    create_layer_ids,
    initial_plan_for_features,
    is_layered_resource,
    reconcile,
    required_network_domains,
    summarize_receipts,
)

from . import bootstrap
from .api.client import DEFAULT_API_VERSION, SpritesApiClient
from .api.exec import SpritesExecClient
from .api.v1 import SpritesV1Api, load_legacy_bundle
from .api.v2 import SpritesV2Api
from .capacity import CreateRateLimiter, create_rate_limiter
from .grants import ensure_workspace_grant, revoke_all_sprite_grants, revoke_workspace_grant
from .images import (
    SpritesApiMode,
    build_sprite_config,
    configured_artifact,
    resolve_api_version,
    sprites_api_mode,
    validate_artifact,
)
from .keepalive import release_keep_awake, renew_keep_awake
from .naming import (
    OWNER_LABEL,
    PRODUCT_LABEL,
    WORKSPACE_TCP_PORT,
    cluster_id_for_project,
    environment_label,
    ownership_labels,
    sprite_labels,
    sprite_name,
    validate_sprite_name,
    verify_sprite_ownership,
    workspace_internal_host,
)
from .policy import (
    POLICY_INSTALL,
    POLICY_OPEN,
    apply_initial_policy,
    rules_for_install_domains,
    select_policy_profile,
    task_internet_mode,
    update_policy,
)
from .services import (
    FILES_SERVICE,
    MOUNT_SERVICE,
    NODE_BIN,
    build_services_for_host,
    build_v1_files_service,
    service_is_running,
    service_is_stopped,
)
from .streams import SUPPORTED_STREAMS, open_service_stream

logger = logging.getLogger(__name__)

CONTROL_SCRIPT = "/opt/puppyone-agent/sprites-control.py"
LAYERS_RUN_SCRIPT = "/opt/puppyone-agent/layers/run.mjs"
_DESKTOP_INSTALL_LOCKS: dict[str, asyncio.Lock] = {}


def _desktop_lock_for(name: str) -> asyncio.Lock:
    lock = _DESKTOP_INSTALL_LOCKS.get(name)
    if lock is None:
        lock = asyncio.Lock()
        _DESKTOP_INSTALL_LOCKS[name] = lock
    return lock


class SpritesRuntimeProvider:
    """Fly Sprites v1/v2 routed implementation of ``RuntimeProvider``."""

    name = "sprites"
    V1_CAPABILITIES = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-filesystem",
        preserves_processes=False,
        streams=SUPPORTED_STREAMS,
        platforms=frozenset({"linux"}),
        topology="single_host",
        host_export_transport="none",
        billing_unit="second",
        pause_keeps_memory=False,
        auto_sleep=True,
        keep_awake="in_machine",
        custom_images=False,
        provisioning_hooks=True,
        in_place_upgrade=False,
    )
    V2_CAPABILITIES = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-filesystem",
        preserves_processes=False,
        streams=SUPPORTED_STREAMS,
        platforms=frozenset({"linux"}),
        topology="host_and_agents",
        host_export_transport="provider_service",
        billing_unit="second",
        pause_keeps_memory=False,
        auto_sleep=True,
        keep_awake="api",
        custom_images=True,
        provisioning_hooks=False,
        in_place_upgrade=False,
    )
    capabilities = V2_CAPABILITIES

    @classmethod
    def capabilities_for(
        cls,
        *,
        binding: Mapping[str, Any] | None = None,
        resource: Mapping[str, Any] | None = None,
    ) -> RuntimeCapabilities:
        version = resolve_api_version(
            resource=dict(resource) if isinstance(resource, Mapping) else None,
            binding=dict(binding) if isinstance(binding, Mapping) else None,
        )
        return cls.V1_CAPABILITIES if version == "v1" else cls.V2_CAPABILITIES

    @classmethod
    def binding_extras(
        cls,
        *,
        host_row: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        if isinstance(host_row, Mapping):
            version = resolve_api_version(
                resource=host_row.get("resource"),
                binding=host_row.get("binding"),
            )
        else:
            version = sprites_api_mode()
        return {"api_version": "v1"} if version == "v1" else {}

    @classmethod
    def workbench_mount_env(
        cls,
        *,
        binding: Mapping[str, Any] | None = None,
        resource: Mapping[str, Any] | None = None,
        host_workbench_id: str | None = None,
        protocol: str | None = None,
    ) -> dict[str, str]:
        version = resolve_api_version(
            resource=dict(resource) if isinstance(resource, Mapping) else None,
            binding=dict(binding) if isinstance(binding, Mapping) else None,
        )
        if host_workbench_id:
            env = {
                "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
                "PUPPYONE_HOST_EXPORT_PROTOCOL": protocol
                or settings.CLOUD_AGENT_FLY_HOST_EXPORT_PROTOCOL,
            }
            if version != "v1":
                env["PUPPYONE_HOST_EXPORT_TRANSPORT"] = "sprites_internal"
            return env
        if version == "v1":
            return {"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"}
        return {}

    @classmethod
    def host_export_endpoint_for_resource(
        cls,
        host_resource: Mapping[str, Any],
    ) -> dict[str, Any]:
        resource_dict = dict(host_resource) if isinstance(host_resource, Mapping) else {}
        if resolve_api_version(resource=resource_dict) == "v1":
            raise ValueError(
                "Sprites v1 runs in single-host mode; upgrade to Sprites v2 for host-export"
            )
        host_machine = str(resource_dict.get("resource_id") or "")
        target = workspace_internal_host(host_machine) if host_machine else ""
        return {
            "transport": "sprites_internal",
            "host_target": target,
            "port": WORKSPACE_TCP_PORT,
            "cluster": resource_dict.get("cluster"),
        }

    def __init__(
        self,
        *,
        api_client: SpritesApiClient | None = None,
        v2: SpritesV2Api | None = None,
        v1: SpritesV1Api | None = None,
        exec_client: SpritesExecClient | None = None,
        v1_exec_client: SpritesExecClient | None = None,
        rate_limiter: CreateRateLimiter | None = None,
    ) -> None:
        beta_version = (settings.CLOUD_AGENT_SPRITES_API_VERSION or DEFAULT_API_VERSION).strip()
        if v2 is not None:
            self.v2 = v2
            self.api_client = api_client or v2.client
        else:
            self.api_client = api_client or SpritesApiClient(
                settings.CLOUD_AGENT_SPRITES_TOKEN,
                api_version=beta_version,
            )
            self.v2 = SpritesV2Api(self.api_client)

        if v1 is not None:
            self.v1 = v1
            self.v1_api_client = v1.client
        else:
            self.v1_api_client = SpritesApiClient(
                settings.CLOUD_AGENT_SPRITES_TOKEN,
                api_version="",
            )
            self.v1 = SpritesV1Api(self.v1_api_client)

        self.exec_client = exec_client or SpritesExecClient(
            settings.CLOUD_AGENT_SPRITES_TOKEN,
            api_version=beta_version,
            kill_session=self.v2.kill_exec_session,
        )
        self.v1_exec_client = v1_exec_client or SpritesExecClient(
            settings.CLOUD_AGENT_SPRITES_TOKEN,
            api_version="",
            kill_session=self.v1.kill_exec_session,
        )
        self.rate_limiter = rate_limiter or create_rate_limiter()

    @staticmethod
    def _labels(resource: dict[str, Any]) -> list[str]:
        return ownership_labels(resource)

    @staticmethod
    def _version(
        resource: dict[str, Any] | None = None,
        artifact: str | None = None,
    ) -> SpritesApiMode:
        return resolve_api_version(resource=resource, artifact=artifact)

    def _api(self, version: SpritesApiMode) -> SpritesV1Api | SpritesV2Api:
        return self.v1 if version == "v1" else self.v2

    def _exec_for(self, version: SpritesApiMode) -> SpritesExecClient:
        return self.v1_exec_client if version == "v1" else self.exec_client

    def artifact(self, image: str) -> str:
        _ = image
        return configured_artifact()

    def validate(self, artifact: str, resource: dict[str, Any] | None = None) -> None:
        validate_artifact(artifact, resource)

    async def preflight(self, artifact: str) -> None:
        self.validate(artifact)
        version = self._version(artifact=artifact)
        if version == "v1":
            await run_blocking(load_legacy_bundle, artifact)
            await self.v1.list_sprites(max_results=1)
            return
        await self.v2.list_sprites(max_results=1)

    def initialize(self, host: Any) -> None:
        version = self._version(resource=host.resource, artifact=host.artifact)
        host.resource["resource_id"] = sprite_name(host.execution_id)
        host.resource["image_id"] = host.artifact
        host.resource["api_version"] = version
        host.resource["workbench_kind"] = getattr(host, "workbench_kind", "project_host")
        if version == "v2":
            host.resource["cluster"] = cluster_id_for_project(host.project_id)

    async def inspect(
        self,
        resource: dict[str, Any],
        *,
        missing: bool = False,
    ) -> dict[str, Any] | None:
        name = validate_sprite_name(resource)
        version = self._version(resource=resource)
        row = await self._api(version).get_sprite(name, missing=missing)
        if row is None:
            return None
        verify_sprite_ownership(row, resource)
        return row

    async def _exec_root(
        self,
        resource: dict[str, Any],
        *command: str,
        version: SpritesApiMode | None = None,
        **kwargs: Any,
    ) -> str:
        """Execute a root control command (direct root on v2 OCI; ``sudo -n`` on v1 Ubuntu)."""
        name = validate_sprite_name(resource)
        effective = version or self._version(resource=resource)
        argv = ["sudo", "-n", "--", *command] if effective == "v1" else list(command)
        return await self._exec_for(effective).execute(name, argv, **kwargs)

    async def _wait_ready(self, host: Any) -> None:
        version = self._version(resource=host.resource, artifact=host.artifact)
        await self._exec_root(
            host.resource,
            "python3",
            CONTROL_SCRIPT,
            "ready",
            host.artifact,
            version=version,
        )

    async def _control_v1(self, host: Any, action: str) -> str:
        return await self._exec_root(
            host.resource,
            "python3",
            CONTROL_SCRIPT,
            action,
            host.artifact,
            version="v1",
        )

    async def run_layers(
        self,
        host: Any,
        argv: Sequence[str],
        *,
        stdin: str | bytes | None = None,
        timeout: float = 120.0,
    ) -> str:
        """Execute ``/opt/puppyone-agent/layers/run.mjs`` as root inside a Sprites 1.0 VM."""
        data = stdin.encode("utf-8") if isinstance(stdin, str) else (stdin or b"")
        return await self._exec_root(
            host.resource,
            NODE_BIN,
            LAYERS_RUN_SCRIPT,
            *argv,
            version="v1",
            data=data,
            timeout=timeout,
        )

    @asynccontextmanager
    async def install_network(self, host: Any, domains: Sequence[str] = ()):
        """Temporarily allow ``domains`` during layer install when egress is restricted."""
        name = validate_sprite_name(host.resource)
        policy_profile = select_policy_profile(host, api_version="v1")
        if policy_profile == POLICY_OPEN or not domains:
            yield
            return
        await self.v1.set_network_policy(name, rules_for_install_domains(domains))
        try:
            yield
        finally:
            with suppress(Exception):
                await update_policy(self.v1, name, policy_profile)

    # -- Allocation (routed by v1 vs v2) --------------------------------------

    async def allocate(self, host: Any) -> None:
        self.validate(host.artifact, host.resource)
        if getattr(host, "restore_point", None):
            raise ValueError("Sprites workspaces cannot restore a legacy Agent snapshot")
        version = self._version(resource=host.resource, artifact=host.artifact)
        host.resource["api_version"] = version
        if version == "v1":
            await self._allocate_v1(host)
            return
        await self._allocate_v2(host)

    async def _allocate_v1(self, host: Any) -> None:
        if host.resource.get("host_workbench_id") or getattr(host, "host_workbench_id", None):
            raise ValueError(
                "Sprites v1 runs in single-host mode; upgrade to Sprites v2 for host-export"
            )
        name = validate_sprite_name(host.resource)
        workbench_kind = getattr(host, "workbench_kind", None) or host.resource.get(
            "workbench_kind", "project_host"
        )
        host.resource["workbench_kind"] = workbench_kind
        bundle = await run_blocking(load_legacy_bundle, host.artifact)

        row = await self.inspect(host.resource, missing=True)
        if row is None:
            await self.rate_limiter.acquire()
            labels = sprite_labels(host.resource, workbench_kind=workbench_kind)
            payload: dict[str, Any] = {
                "name": name,
                "labels": labels,
                "url_settings": {"auth": "sprite"},
            }
            with suppress(FileExistsError):
                await self.v1.create_sprite(payload)
            row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Created Sprite could not be inspected")
        host.resource["sprites_id"] = row["id"]

        policy_profile = select_policy_profile(host, api_version="v1")
        command, preamble = bootstrap.invocation(inspect.getsource(bootstrap), host.artifact)
        await self._exec_root(
            host.resource,
            *command,
            version="v1",
            data=preamble + bundle,
            timeout=300.0,
        )

        # Write allocation-time plan (background layers start `pending`) and ensure
        # `when=create` layers (`system-base`, `computer-use`) before starting files service.
        init_plan = initial_plan_for_features(getattr(host, "sandbox_features", ()) or ())
        create_ids = create_layer_ids(init_plan)
        if policy_profile != POLICY_OPEN and not required_network_domains(create_ids):
            await apply_initial_policy(self.v1, name, policy_profile)
        status_payload = await reconcile.ensure(host, self, create_ids, plan=init_plan)
        host.resource["provisioning"] = "layers"
        host.resource["layers"] = summarize_receipts(status_payload)

        definition = build_v1_files_service(
            host,
            internet_mode=task_internet_mode(policy_profile),
        )
        await self.v1.put_service(name, FILES_SERVICE, definition)
        await self._start_v1(host, _reconcile_layers=False)
        host.resource["allocation_pending"] = False

    async def _allocate_v2(self, host: Any) -> None:
        name = validate_sprite_name(host.resource)
        cluster = host.resource.get("cluster") or cluster_id_for_project(host.resource["project_id"])
        host.resource["cluster"] = cluster
        workbench_kind = getattr(host, "workbench_kind", None) or host.resource.get(
            "workbench_kind", "project_host"
        )
        host.resource["workbench_kind"] = workbench_kind

        row = await self.inspect(host.resource, missing=True)
        if row is None:
            await self.rate_limiter.acquire()
            labels = sprite_labels(host.resource, workbench_kind=workbench_kind)
            config = build_sprite_config(
                host.artifact,
                workbench_kind=workbench_kind,
                machine_guest=getattr(host, "machine_guest", None),
            )
            payload: dict[str, Any] = {
                "name": name,
                "cluster_id": cluster,
                "labels": labels,
                "config": config,
                "start": False,
                "url_settings": {"auth": "sprite"},
            }
            with suppress(FileExistsError):
                await self.v2.create_sprite(payload)
            row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Created Sprite could not be inspected")
        host.resource["sprites_id"] = row["id"]

        # Set egress policy BEFORE first start to avoid Sprites 2's first-rule cold restart.
        policy_profile = select_policy_profile(host, api_version="v2")
        await apply_initial_policy(self.v2, name, policy_profile)

        services = build_services_for_host(
            host,
            internet_mode=task_internet_mode(policy_profile),
        )
        for service_name, definition in services.items():
            await self.v2.put_service(name, service_name, definition)

        await self._start_v2(host)
        host.resource["allocation_pending"] = False

    # -- Start / Resume -------------------------------------------------------

    async def resume(self, host: Any) -> None:
        if host.resource.get("allocation_pending"):
            await self.allocate(host)
            return
        await self._start(host)

    async def _start(self, host: Any) -> None:
        version = self._version(resource=host.resource, artifact=host.artifact)
        if version == "v1":
            await self._start_v1(host)
            return
        await self._start_v2(host)

    async def _start_v1(self, host: Any, *, _reconcile_layers: bool = True) -> None:
        self.validate(host.artifact, host.resource)
        name = validate_sprite_name(host.resource)
        row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Sprite no longer exists")
        service = await self.v1.get_service(name, FILES_SERVICE, missing=True)
        if not service_is_running(service):
            await self.v1.start_service(name, FILES_SERVICE)
        # Waits for boot-specific readiness marker and renews a 5m hold via sealed api.sock.
        await self._control_v1(host, "hold")
        host.attached = True
        if _reconcile_layers and is_layered_resource(host.resource):
            status_payload = await reconcile.read(host, self)
            init_plan = initial_plan_for_features(getattr(host, "sandbox_features", ()) or ())
            expected_create = create_layer_ids(init_plan)
            layers_map = status_payload.get("layers") or {}
            missing_create = [
                layer_id
                for layer_id in expected_create
                if (layers_map.get(layer_id) or {}).get("state") not in {"ready", "outdated"}
            ]
            if missing_create:
                status_payload = await reconcile.ensure(host, self, missing_create)
            host.resource["layers"] = summarize_receipts(status_payload)

    async def _start_v2(self, host: Any) -> None:
        self.validate(host.artifact, host.resource)
        name = validate_sprite_name(host.resource)
        row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Sprite no longer exists")
        if row.get("status") != "running":
            await self.v2.start_sprite(name)
        service = await self.v2.get_service(name, FILES_SERVICE, missing=True)
        if not service_is_running(service):
            await self.v2.start_service(name, FILES_SERVICE)
        await renew_keep_awake(self.v2, name)
        await self._wait_ready(host)
        host.attached = True

    # -- Lazy Desktop Installation (Sprites 1.0 only; 0s no-op on Sprites 2) --

    async def is_desktop_installed(self, host: Any) -> bool:
        """Fast check for on-demand Desktop readiness (always True on Sprites 2 OCI)."""
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version != "v1":
            return True
        if is_layered_resource(host.resource):
            try:
                status_payload = await reconcile.read(host, self)
            except Exception:
                return False
            return (status_payload.get("layers") or {}).get("desktop", {}).get("state") == "ready"
        try:
            await self._exec_root(
                host.resource,
                "test",
                "-f",
                bootstrap.DESKTOP_MARKER,
                version="v1",
                timeout=15.0,
            )
            return True
        except WorkerDisconnected:
            return False

    async def ensure_desktop_installed(self, host: Any) -> bool:
        """Install TigerVNC + XFCE4 + non-snap Chrome once on Sprites 1.0; no-op on v2.

        Returns True if installation ran, False if already installed (or v2).
        """
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version != "v1":
            return False
        name = validate_sprite_name(host.resource)
        async with _desktop_lock_for(name):
            if await self.is_desktop_installed(host):
                return False
            if is_layered_resource(host.resource):
                await reconcile.ensure(host, self, ["desktop"])
                return True
            policy_profile = select_policy_profile(host, api_version="v1")
            if policy_profile != POLICY_OPEN:
                await update_policy(self.v1, name, POLICY_INSTALL)
            try:
                await self._exec_root(
                    host.resource,
                    "/bin/sh",
                    bootstrap.DESKTOP_INSTALL_SCRIPT,
                    version="v1",
                    timeout=420.0,
                )
            finally:
                if policy_profile != POLICY_OPEN:
                    with suppress(Exception):
                        await update_policy(self.v1, name, policy_profile)
            return True

    async def ensure_npm_installed(self, host: Any) -> bool:
        """Ensure ``/usr/local/bin/npm`` (and ``npx``) exist on Sprites 1.0 VMs for BYO CLI installs.

        Newly bootstrapped v1 Sprites get these shims during ``bootstrap.install()``;
        this idempotent fast-path also repairs already-provisioned v1 Sprites in-place
        (~100ms when already present, ~200ms when wrapping Sprites' preinstalled NVM npm).
        No-op on Sprites 2 OCI images.
        """
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version != "v1":
            return False
        script = (
            'if [ -x /usr/local/bin/npm ] || command -v npm >/dev/null 2>&1; then exit 0; fi; '
            'NVM_BIN=$(ls -d /.sprite/languages/node/nvm/versions/node/v*/bin 2>/dev/null '
            '| sort -V | tail -n 1); '
            'if [ -n "$NVM_BIN" ] && [ -x "$NVM_BIN/node" ] '
            '&& [ -f "$NVM_BIN/../lib/node_modules/npm/bin/npm-cli.js" ]; then '
            'printf \'#!/bin/sh\\nexec "%s/node" "%s/../lib/node_modules/npm/bin/npm-cli.js" "$@"\\n\' '
            '"$NVM_BIN" "$NVM_BIN" > /usr/local/bin/npm; '
            'chmod 755 /usr/local/bin/npm; '
            'if [ -f "$NVM_BIN/../lib/node_modules/npm/bin/npx-cli.js" ] '
            '&& [ ! -e /usr/local/bin/npx ]; then '
            'printf \'#!/bin/sh\\nexec "%s/node" "%s/../lib/node_modules/npm/bin/npx-cli.js" "$@"\\n\' '
            '"$NVM_BIN" "$NVM_BIN" > /usr/local/bin/npx; '
            'chmod 755 /usr/local/bin/npx; '
            'fi; exit 0; fi; '
            'DEBIAN_FRONTEND=noninteractive apt-get update -qq '
            '&& DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends npm'
        )
        await self._exec_root(
            host.resource,
            "/bin/sh",
            "-c",
            script,
            version="v1",
            timeout=120.0,
        )
        return True

    # -- Connection, channels, streams ----------------------------------------

    async def attach(self, host: Any) -> None:
        await self.connect_task(host, host.resource, None)

    async def running_connection(self, host: Any) -> RuntimeConnection:
        self.validate(host.artifact, host.resource)
        async with asyncio.timeout(10):
            for attempt in range(8):
                row = await self.inspect(host.resource)
                if row and row.get("status") == "running":
                    break
                if attempt == 7:
                    raise WorkerDisconnected("Workbench lifecycle must wake the Sprite")
                await asyncio.sleep(0.25)
        await self._wait_ready(host)
        return RuntimeConnection(resource_identity(host.resource))

    async def prepare_connection(self, host: Any) -> RuntimeConnection:
        return await self.running_connection(host)

    async def connect_task(
        self,
        host: Any,
        resource: dict[str, Any],
        connection: RuntimeConnection | None,
    ) -> None:
        if resource.get("image_id") != host.artifact:
            raise WorkerDisconnected("Sprites worker artifact changed")
        host.resource = resource
        connection = connection or await self.running_connection(host)
        connection.validate(resource)
        host.connection, host.attached = connection, True

    async def open_channel(self, host: Any) -> None:
        if host.connection is None:
            host.connection = await self.running_connection(host)
        host.connection.validate(host.resource)
        name = validate_sprite_name(host.resource)
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        command = list(host.attached_control_command())
        if version == "v1":
            if command and command[0] == "node":
                command[0] = "/usr/local/bin/node"
            command = ["sudo", "-n", "--", *command]
        host.handle = await self._exec_for(version).open_text(name, command)
        channel = host.handle

        async def read() -> None:
            try:
                await channel.read(host._output)
            finally:
                await host._disconnected()

        host.reader = asyncio.create_task(read())

    async def open_service(self, host: Any, service: str) -> None:
        if service != "files":
            raise ValueError("Unsupported Sprites workspace service")
        await self.open_channel(host)

    async def open_stream(self, host: Any, service: str) -> RuntimeStream:
        if host.connection is None:
            host.connection = await self.running_connection(host)
        host.connection.validate(host.resource)
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version == "v1" and service in {"screen", "screen_signal"}:
            await self.ensure_desktop_installed(host)
        return await open_service_stream(
            self._exec_for(version),
            host.resource,
            service,
            use_sudo=(version == "v1"),
        )

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        async with asyncio.timeout(timeout):
            await host.handle.send(data.encode("utf-8"))

    async def disconnect(self, host: Any) -> None:
        if host.handle:
            channel, host.handle = host.handle, None
            name = validate_sprite_name(host.resource)
            version = self._version(resource=host.resource)
            await self._exec_for(version).finish(name, channel)

    async def close_channel(self, host: Any) -> None:
        await self.disconnect(host)
        host.connection = None
        await self.aclose()

    async def aclose(self) -> None:
        await self.v2.close()
        if self.v1.client is not self.v2.client:
            await self.v1.close()

    async def renew(self, host: Any) -> None:
        name = validate_sprite_name(host.resource)
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version == "v1":
            await self._control_v1(host, "hold")
            return
        await renew_keep_awake(self.v2, name)

    async def pause(self, host: Any) -> RuntimeTransition:
        return await self.pause_resource(host)

    async def pause_resource(self, host: Any) -> RuntimeTransition:
        version = self._version(resource=host.resource, artifact=getattr(host, "artifact", None))
        if version == "v1":
            return await self._pause_v1(host)
        return await self._pause_v2(host)

    async def _pause_v1(self, host: Any) -> RuntimeTransition:
        name = validate_sprite_name(host.resource)
        await self.inspect(host.resource)
        await self._control_v1(host, "release")

        files_svc = await self.v1.get_service(name, FILES_SERVICE, missing=True)
        if files_svc is not None and not service_is_stopped(files_svc):
            try:
                await self.v1.stop_service(name, FILES_SERVICE)
            except FileExistsError:
                refreshed = await self.v1.get_service(name, FILES_SERVICE, missing=True)
                if not service_is_stopped(refreshed):
                    raise WorkerDisconnected("Sprites file service did not stop") from None

        for session in await self.v1.list_exec_sessions(name):
            session_id = session.get("id") or session.get("session_id")
            if session_id:
                await self.v1.kill_exec_session(name, str(session_id))

        async with asyncio.timeout(120):
            while True:
                row = await self.inspect(host.resource)
                if row and (
                    row.get("status") in {"warm", "suspended"}
                    or (row.get("status") == "cold" and row.get("last_running_at"))
                ):
                    break
                await asyncio.sleep(1)

        return RuntimeTransition(resource_identity(host.resource), True, False)

    async def _pause_v2(self, host: Any) -> RuntimeTransition:
        name = validate_sprite_name(host.resource)
        await self.inspect(host.resource)

        # Stop mount service first on Tier 2 Agent Sprites so the TCP tunnel
        # never holds the Project Host Sprite awake or reconnects during pause.
        if host.resource.get("host_workbench_id") or getattr(host, "host_workbench_id", None):
            with suppress(Exception):
                await self.v2.stop_service(name, MOUNT_SERVICE)

        await release_keep_awake(self.v2, name)

        files_svc = await self.v2.get_service(name, FILES_SERVICE, missing=True)
        if files_svc is not None and not service_is_stopped(files_svc):
            try:
                await self.v2.stop_service(name, FILES_SERVICE)
            except FileExistsError:
                refreshed = await self.v2.get_service(name, FILES_SERVICE, missing=True)
                if not service_is_stopped(refreshed):
                    raise WorkerDisconnected("Sprites file service did not stop") from None

        for session in await self.v2.list_exec_sessions(name):
            session_id = session.get("id") or session.get("session_id")
            if session_id:
                await self.v2.kill_exec_session(name, str(session_id))

        with suppress(FileExistsError):
            await self.v2.stop_sprite(name)

        async with asyncio.timeout(120):
            while True:
                row = await self.inspect(host.resource)
                if row and (
                    row.get("status") in {"warm", "suspended"}
                    or (row.get("status") == "cold" and row.get("last_running_at"))
                ):
                    break
                await asyncio.sleep(1)

        return RuntimeTransition(resource_identity(host.resource), True, False)

    # -- Tier 2 host-export provider hooks (Sprites 2 only; fail-closed on v1) -

    def host_export_endpoint(self, host_resource: dict[str, Any]) -> dict[str, Any]:
        if self._version(resource=host_resource) == "v1":
            raise ValueError(
                "Sprites v1 runs in single-host mode; upgrade to Sprites v2 for host-export"
            )
        host_name = validate_sprite_name(host_resource)
        return {
            "transport": "sprites_internal",
            "host_target": workspace_internal_host(host_name),
            "port": WORKSPACE_TCP_PORT,
            "cluster": host_resource.get("cluster"),
        }

    async def ensure_host_export_grant(
        self,
        agent_workbench_id: str,
        agent_resource: dict[str, Any],
        host_resource: dict[str, Any],
    ) -> str:
        if (
            self._version(resource=host_resource) == "v1"
            or self._version(resource=agent_resource) == "v1"
        ):
            raise ValueError("Sprites v1 does not support ServiceGrant host-export")
        return await ensure_workspace_grant(
            self.v2,
            agent_workbench_id=agent_workbench_id,
            agent_resource=agent_resource,
            host_resource=host_resource,
        )

    async def revoke_host_export_grant(self, grant_id: str | None) -> None:
        await revoke_workspace_grant(self.v2, grant_id)

    async def start_mount_service(self, agent_resource: dict[str, Any]) -> None:
        if self._version(resource=agent_resource) == "v1":
            return
        name = validate_sprite_name(agent_resource)
        await self.v2.start_service(name, MOUNT_SERVICE)

    async def stop_mount_service(self, agent_resource: dict[str, Any]) -> None:
        if self._version(resource=agent_resource) == "v1":
            return
        name = validate_sprite_name(agent_resource)
        await self.v2.stop_service(name, MOUNT_SERVICE)

    # -- Resolution, reclamation & deletion -----------------------------------

    async def resolve(self, resource: dict[str, Any]) -> list[dict[str, Any]]:
        row = await self.inspect(resource, missing=True)
        if row is None:
            return []
        return [{**resource, "sprites_id": row["id"]}]

    async def cleanup(self, resource: dict[str, Any]) -> None:
        if await self.inspect(resource, missing=True) is not None:
            name = validate_sprite_name(resource)
            version = self._version(resource=resource)
            if version == "v2":
                grant_id = (resource.get("host_export") or {}).get("grant_id")
                if grant_id:
                    with suppress(Exception):
                        await revoke_workspace_grant(self.v2, grant_id)
                with suppress(Exception):
                    await revoke_all_sprite_grants(self.v2, name)
            await self._api(version).delete_sprite(name)

    async def recreate(self, host: Any) -> None:
        raise WorkspaceDiskLost("The Sprite and its filesystem no longer exist")

    async def destroy_workspace(self, resource: dict[str, Any]) -> None:
        await self.cleanup(resource)

    async def _identity_resource(
        self,
        resource_id: str,
        pool: str,
    ) -> tuple[dict[str, Any], dict[str, Any] | None, SpritesApiMode]:
        if pool != "runtime":
            raise ValueError("Sprites has no legacy Scope Sandbox account")
        version = sprites_api_mode()
        resource = {"provider": self.name, "resource_id": resource_id, "api_version": version}
        name = validate_sprite_name(resource)
        row = await self._api(version).get_sprite(name, missing=True)
        if row and (row.get("name") != resource_id or OWNER_LABEL not in row.get("labels", [])):
            raise PermissionError("Sprite is not an owned workspace")
        return resource, row, version

    async def destroy_resource(self, resource_id: str, *, pool: str = "runtime") -> None:
        resource, row, version = await self._identity_resource(resource_id, pool)
        if row is not None:
            name = validate_sprite_name(resource)
            if version == "v2":
                with suppress(Exception):
                    await revoke_all_sprite_grants(self.v2, name)
            await self._api(version).delete_sprite(name)

    async def resource_absent(self, resource_id: str, *, pool: str = "runtime") -> bool:
        _, row, _ = await self._identity_resource(resource_id, pool)
        return row is None

    async def find_orphan_sprites(
        self,
        known_resource_ids: set[str],
        *,
        app_env: str | None = None,
    ) -> list[dict[str, Any]]:
        """List Sprites owned by PuppyOne in this environment absent from ``known_resource_ids``."""
        env_tag = environment_label(app_env)
        version = sprites_api_mode()
        if version == "v1":
            listing = await self.v1.list_sprites(prefix="pw-")
        else:
            listing = await self.v2.list_sprites(labels=[PRODUCT_LABEL, env_tag, OWNER_LABEL])
        sprites = listing.get("sprites") or listing.get("data") or []
        orphans: list[dict[str, Any]] = []
        for item in sprites:
            if not isinstance(item, dict):
                continue
            labels = set(item.get("labels") or ())
            name = str(item.get("name") or "")
            if (
                {PRODUCT_LABEL, env_tag, OWNER_LABEL}.issubset(labels)
                and name
                and name not in known_resource_ids
            ):
                orphans.append(item)
        return orphans

    def bind_recovery(self, host: Any) -> None:
        raise ValueError("Sprites does not support legacy Agent snapshot recovery")

    def restore_directory(self, recovery: dict[str, Any] | None) -> None:
        if recovery:
            raise ValueError("Sprites does not restore legacy Agent snapshots")
        return None

    async def snapshot(self, host: Any) -> None:
        raise ValueError("Sprites uses retained workspace files, not legacy Agent snapshots")
