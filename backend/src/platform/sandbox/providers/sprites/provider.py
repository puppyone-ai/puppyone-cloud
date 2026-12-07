"""Fly Sprites 2 RuntimeProvider orchestration (Level 3).

Composes single-responsibility Level 4 domain modules over the version-isolated
Level 5 API layer. No provider credentials or registry secrets ever enter a
Sprite. All existing Fly Machine resources remain untouched on ``providers/fly``.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from typing import Any

from src.config import settings
from src.platform.sandbox.errors import WorkerDisconnected, WorkspaceDiskLost
from src.platform.sandbox.port import (
    RuntimeCapabilities,
    RuntimeConnection,
    RuntimeStream,
    RuntimeTransition,
    resource_identity,
)

from .api.client import DEFAULT_API_VERSION, SpritesApiClient
from .api.exec import SpritesExecClient
from .api.v2 import SpritesV2Api
from .capacity import CreateRateLimiter, create_rate_limiter
from .grants import ensure_workspace_grant, revoke_all_sprite_grants, revoke_workspace_grant
from .images import build_sprite_config, configured_artifact, validate_artifact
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
from .policy import apply_initial_policy, select_policy_profile, task_internet_mode
from .services import (
    FILES_SERVICE,
    MOUNT_SERVICE,
    build_services_for_host,
    service_is_running,
    service_is_stopped,
)
from .streams import SUPPORTED_STREAMS, open_service_stream

logger = logging.getLogger(__name__)

CONTROL_SCRIPT = "/opt/puppyone-agent/sprites-control.py"


class SpritesRuntimeProvider:
    """Fly Sprites 2 implementation of ``RuntimeProvider``."""

    name = "sprites"
    capabilities = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-filesystem",
        preserves_processes=False,
        streams=SUPPORTED_STREAMS,
    )

    def __init__(
        self,
        *,
        api_client: SpritesApiClient | None = None,
        v2: SpritesV2Api | None = None,
        exec_client: SpritesExecClient | None = None,
        rate_limiter: CreateRateLimiter | None = None,
    ) -> None:
        api_version = (settings.CLOUD_AGENT_SPRITES_API_VERSION or DEFAULT_API_VERSION).strip()
        if v2 is not None:
            self.v2 = v2
            self.api_client = api_client or v2.client
        else:
            self.api_client = api_client or SpritesApiClient(
                settings.CLOUD_AGENT_SPRITES_TOKEN,
                api_version=api_version,
            )
            self.v2 = SpritesV2Api(self.api_client)
        self.exec_client = exec_client or SpritesExecClient(
            settings.CLOUD_AGENT_SPRITES_TOKEN,
            api_version=api_version,
            kill_session=self.v2.kill_exec_session,
        )
        self.rate_limiter = rate_limiter or create_rate_limiter()

    @staticmethod
    def _labels(resource: dict[str, Any]) -> list[str]:
        return ownership_labels(resource)

    def artifact(self, image: str) -> str:
        _ = image
        return configured_artifact()

    def validate(self, artifact: str, resource: dict[str, Any] | None = None) -> None:
        validate_artifact(artifact, resource)

    async def preflight(self, artifact: str) -> None:
        self.validate(artifact)
        await self.v2.list_sprites(max_results=1)

    def initialize(self, host: Any) -> None:
        host.resource["resource_id"] = sprite_name(host.execution_id)
        host.resource["cluster"] = cluster_id_for_project(host.project_id)
        host.resource["image_id"] = host.artifact
        host.resource["workbench_kind"] = getattr(host, "workbench_kind", "project_host")

    async def inspect(
        self,
        resource: dict[str, Any],
        *,
        missing: bool = False,
    ) -> dict[str, Any] | None:
        name = validate_sprite_name(resource)
        row = await self.v2.get_sprite(name, missing=missing)
        if row is None:
            return None
        verify_sprite_ownership(row, resource)
        return row

    async def _exec_root(self, resource: dict[str, Any], *command: str, **kwargs: Any) -> str:
        """Execute a root control command directly (custom OCI image runs as USER root)."""
        name = validate_sprite_name(resource)
        return await self.exec_client.execute(name, list(command), **kwargs)

    async def _wait_ready(self, host: Any) -> None:
        await self._exec_root(host.resource, "python3", CONTROL_SCRIPT, "ready", host.artifact)

    async def allocate(self, host: Any) -> None:
        self.validate(host.artifact, host.resource)
        if getattr(host, "restore_point", None):
            raise ValueError("Sprites workspaces cannot restore a legacy Agent snapshot")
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
        policy_profile = select_policy_profile(host)
        await apply_initial_policy(self.v2, name, policy_profile)

        services = build_services_for_host(
            host,
            internet_mode=task_internet_mode(policy_profile),
        )
        for service_name, definition in services.items():
            await self.v2.put_service(name, service_name, definition)

        await self._start(host)
        host.resource["allocation_pending"] = False

    async def resume(self, host: Any) -> None:
        if host.resource.get("allocation_pending"):
            await self.allocate(host)
            return
        await self._start(host)

    async def _start(self, host: Any) -> None:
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
        host.handle = await self.exec_client.open_text(name, list(host.attached_control_command()))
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
        return await open_service_stream(self.exec_client, host.resource, service)

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        async with asyncio.timeout(timeout):
            await host.handle.send(data.encode("utf-8"))

    async def disconnect(self, host: Any) -> None:
        if host.handle:
            channel, host.handle = host.handle, None
            name = validate_sprite_name(host.resource)
            await self.exec_client.finish(name, channel)

    async def close_channel(self, host: Any) -> None:
        await self.disconnect(host)
        host.connection = None
        await self.aclose()

    async def aclose(self) -> None:
        await self.v2.close()

    async def renew(self, host: Any) -> None:
        name = validate_sprite_name(host.resource)
        await renew_keep_awake(self.v2, name)

    async def pause(self, host: Any) -> RuntimeTransition:
        return await self.pause_resource(host)

    async def pause_resource(self, host: Any) -> RuntimeTransition:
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

    # -- Tier 2 host-export provider hooks (duck-typed by workspace lifecycle) --

    def host_export_endpoint(self, host_resource: dict[str, Any]) -> dict[str, Any]:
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
        return await ensure_workspace_grant(
            self.v2,
            agent_workbench_id=agent_workbench_id,
            agent_resource=agent_resource,
            host_resource=host_resource,
        )

    async def revoke_host_export_grant(self, grant_id: str | None) -> None:
        await revoke_workspace_grant(self.v2, grant_id)

    async def start_mount_service(self, agent_resource: dict[str, Any]) -> None:
        name = validate_sprite_name(agent_resource)
        await self.v2.start_service(name, MOUNT_SERVICE)

    async def stop_mount_service(self, agent_resource: dict[str, Any]) -> None:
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
            grant_id = (resource.get("host_export") or {}).get("grant_id")
            if grant_id:
                with suppress(Exception):
                    await revoke_workspace_grant(self.v2, grant_id)
            with suppress(Exception):
                await revoke_all_sprite_grants(self.v2, name)
            await self.v2.delete_sprite(name)

    async def recreate(self, host: Any) -> None:
        raise WorkspaceDiskLost("The Sprite and its filesystem no longer exist")

    async def destroy_workspace(self, resource: dict[str, Any]) -> None:
        await self.cleanup(resource)

    async def _identity_resource(
        self,
        resource_id: str,
        pool: str,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        if pool != "runtime":
            raise ValueError("Sprites has no legacy Scope Sandbox account")
        resource = {"provider": self.name, "resource_id": resource_id}
        name = validate_sprite_name(resource)
        row = await self.v2.get_sprite(name, missing=True)
        if row and (row.get("name") != resource_id or OWNER_LABEL not in row.get("labels", [])):
            raise PermissionError("Sprite is not an owned workspace")
        return resource, row

    async def destroy_resource(self, resource_id: str, *, pool: str = "runtime") -> None:
        resource, row = await self._identity_resource(resource_id, pool)
        if row is not None:
            name = validate_sprite_name(resource)
            with suppress(Exception):
                await revoke_all_sprite_grants(self.v2, name)
            await self.v2.delete_sprite(name)

    async def resource_absent(self, resource_id: str, *, pool: str = "runtime") -> bool:
        _, row = await self._identity_resource(resource_id, pool)
        return row is None

    async def find_orphan_sprites(
        self,
        known_resource_ids: set[str],
        *,
        app_env: str | None = None,
    ) -> list[dict[str, Any]]:
        """List Sprites owned by PuppyOne in this environment absent from ``known_resource_ids``."""
        env_tag = environment_label(app_env)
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
