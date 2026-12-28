from __future__ import annotations

import asyncio
from collections.abc import Mapping
from contextlib import suppress
from typing import Any

from src.config import settings
from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.port import (
    HOST_EXPORT_COLLABORATION_MODE,
    RuntimeCapabilities,
    RuntimeTransition,
    resource_identity,
)
from src.shared_types.compute_target import TARGETS

from ...identity import OCI
from ...integrations.sprites.client import DEFAULT_API_VERSION, SpritesApiClient
from ...integrations.sprites.naming import (
    WORKSPACE_TCP_PORT,
    sprite_labels,
    workspace_internal_host,
)
from ...integrations.sprites.policy import (
    apply_initial_policy,
    select_policy_profile,
    task_internet_mode,
)
from ...integrations.sprites.runtime import SpriteRuntime
from ...integrations.sprites.services import (
    FILES_SERVICE,
    MOUNT_SERVICE,
    service_is_running,
    service_is_stopped,
)
from ...integrations.sprites.streams import SUPPORTED_STREAMS
from .api import SpritesV2Api
from .grants import ensure_workspace_grant, revoke_all_sprite_grants, revoke_workspace_grant
from .images import build_sprite_config, validate_image_auth
from .keepalive import release_keep_awake, renew_keep_awake
from .services import build_services_for_host


def _workspace_hosts(name: str) -> tuple[str, str]:
    # The V2 API qualifies service URLs with the default cluster. Older
    # persisted bindings use the same-cluster short form.
    return workspace_internal_host(name), workspace_internal_host(name, cluster="default")


class SpritesV2Provider(SpriteRuntime):
    name = "sprites_v2"
    generation = "v2"
    backend = "sprites_2"
    capabilities = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-filesystem",
        preserves_processes=False,
        streams=SUPPORTED_STREAMS,
        platforms=frozenset({"linux"}),
        topology=TARGETS[name].topology,
        host_export_transport=TARGETS[name].export,
        billing_unit="second",
        pause_keeps_memory=False,
        auto_sleep=True,
        keep_awake="api",
        custom_images=True,
        provisioning_hooks=False,
        in_place_upgrade=False,
    )

    def __init__(self, *, api_client=None, v2=None, exec_client=None, rate_limiter=None):
        version = (settings.CLOUD_AGENT_SPRITES_API_VERSION or DEFAULT_API_VERSION).strip()
        api = v2 or SpritesV2Api(
            api_client or SpritesApiClient(settings.sprites_token(self.name), api_version=version),
            organization=settings.CLOUD_AGENT_SPRITES_V2_ORG,
        )
        super().__init__(api, exec_client, rate_limiter)

    def artifact(self, image: str) -> str:
        return settings.CLOUD_AGENT_SPRITES_IMAGE.strip()

    def validate_image(self, artifact, resource):
        if not OCI.fullmatch(artifact or ""):
            raise ValueError("Sprites requires a digest-pinned OCI image (repo@sha256:...)")
        validate_image_auth(settings.CLOUD_AGENT_SPRITES_IMAGE_AUTH)

    async def preflight(self, artifact: str) -> None:
        self.validate(artifact)
        await self.api.list_sprites(max_results=1)

    @staticmethod
    def workbench_mount_env(*, host_workbench_id=None, protocol=None, **kwargs):
        if not host_workbench_id:
            return {}
        return {
            "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
            "PUPPYONE_HOST_EXPORT_PROTOCOL": protocol
            or settings.CLOUD_AGENT_HOST_EXPORT_PROTOCOL,
            "PUPPYONE_HOST_EXPORT_TRANSPORT": "sprites_internal",
        }

    async def renew(self, host: Any) -> None:
        await renew_keep_awake(self.api, self._name(host.resource))

    async def _allocate(self, host: Any) -> None:
        name = self._name(host.resource)
        workbench_kind = getattr(host, "workbench_kind", None) or host.resource.get(
            "workbench_kind", "project_host"
        )
        host.resource["workbench_kind"] = workbench_kind

        policy_profile = select_policy_profile(host, api_version="v2")
        services = build_services_for_host(host, internet_mode=task_internet_mode(policy_profile))
        created = False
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
                "labels": labels,
                "config": config,
                "services": services,
                "start": False,
                "url_settings": {"auth": "sprite"},
            }
            with suppress(FileExistsError):
                await self.api.create_sprite(payload)
                created = True
            row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Created Sprite could not be inspected")
        host.resource["sprites_id"] = row["id"]

        # A service PUT can wake a cold Sprite. Register at creation and set the
        # policy before either an explicit start or a repair of an older allocation.
        await apply_initial_policy(self.api, name, policy_profile)

        if not created:
            existing = row.get("services") or {}
            for service_name, definition in services.items():
                if service_name not in existing:
                    await self.api.put_service(name, service_name, definition)

        await self._start(host)
        host.resource["allocation_pending"] = False

    async def _start(self, host: Any) -> None:
        self.validate(host.artifact, host.resource)
        name = self._name(host.resource)
        row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Sprite no longer exists")
        if row.get("status") != "running":
            # A warm stop has already ended the processes. With our OCI image
            # the warm wake can stall before the guest agent is reachable.
            # Boot from the retained files, never discard a suspended session.
            await self.api.start_sprite(name, cold=row.get("status") == "warm")
        service = await self.api.get_service(name, FILES_SERVICE, missing=True)
        if not service_is_running(service):
            await self.api.start_service(name, FILES_SERVICE)
        await renew_keep_awake(self.api, name)
        await self._wait_ready(host)
        if host.resource.get("workbench_kind") == "project_host":
            status = await self.api.get_service(name, "workspace")
            if status and status.get("internal_url"):
                for address in _workspace_hosts(name):
                    if status["internal_url"] == f"tcp://{address}:{WORKSPACE_TCP_PORT}":
                        host.resource["workspace_host"] = address
                        break
                else:
                    raise WorkerDisconnected("Invalid project workspace service endpoint")
        host.attached = True

    async def pause_resource(self, host: Any) -> RuntimeTransition:
        name = self._name(host.resource)
        await self.inspect(host.resource)

        # Stop mount service first on Tier 2 Agent Sprites so the TCP tunnel
        # never holds the Project Host Sprite awake or reconnects during pause.
        if host.resource.get("host_workbench_id") or getattr(host, "host_workbench_id", None):
            with suppress(Exception):
                await self.api.stop_service(name, MOUNT_SERVICE)

        await release_keep_awake(self.api, name)

        files_svc = await self.api.get_service(name, FILES_SERVICE, missing=True)
        if files_svc is not None and not service_is_stopped(files_svc):
            try:
                await self.api.stop_service(name, FILES_SERVICE)
            except FileExistsError:
                refreshed = await self.api.get_service(name, FILES_SERVICE, missing=True)
                if not service_is_stopped(refreshed):
                    raise WorkerDisconnected("Sprites file service did not stop") from None

        for session in await self.api.list_exec_sessions(name):
            session_id = session.get("id") or session.get("session_id")
            if session_id:
                await self.api.kill_exec_session(name, str(session_id))

        with suppress(FileExistsError):
            await self.api.stop_sprite(name)

        async with asyncio.timeout(120):
            while True:
                row = await self.inspect(host.resource)
                # GET returns SpriteResponse. A cold creation snapshot with no
                # run timestamp cannot confirm the machine has stopped.
                if row and (
                    row.get("status") in {"warm", "suspended"}
                    or (row.get("status") == "cold" and row.get("last_running_at"))
                ):
                    break
                await asyncio.sleep(1)

        return RuntimeTransition(resource_identity(host.resource), True, False)

    @staticmethod
    def host_export_endpoint_for_resource(resource: Mapping[str, Any]) -> dict[str, Any]:
        name = str(resource.get("resource_id") or "")
        allowed = _workspace_hosts(name)
        target = resource.get("workspace_host", allowed[0])
        if target not in allowed:
            raise ValueError("Workspace endpoint does not match its binding")
        return {
            "transport": "sprites_internal",
            "host_target": target,
            "port": WORKSPACE_TCP_PORT,
            "cluster": resource.get("cluster"),
        }

    def host_export_endpoint(self, host_resource: dict[str, Any]) -> dict[str, Any]:
        self._name(host_resource)
        return self.host_export_endpoint_for_resource(host_resource)

    async def ensure_host_export_grant(
        self, agent_workbench_id: str, agent_resource: dict[str, Any], host_resource: dict[str, Any]
    ) -> str:
        self._check_resource(host_resource)
        self._check_resource(agent_resource)
        return await ensure_workspace_grant(
            self.api,
            agent_workbench_id=agent_workbench_id,
            agent_resource=agent_resource,
            host_resource=host_resource,
        )

    async def revoke_host_export_grant(self, grant_id: str | None) -> None:
        await revoke_workspace_grant(self.api, grant_id)

    async def start_mount_service(self, agent_resource: dict[str, Any]) -> None:
        await self.api.start_service(self._name(agent_resource), MOUNT_SERVICE)

    async def stop_mount_service(self, agent_resource: dict[str, Any]) -> None:
        await self.api.stop_service(self._name(agent_resource), MOUNT_SERVICE)

    async def _before_delete(self, resource: dict[str, Any]) -> None:
        await revoke_workspace_grant(self.api, (resource.get("host_export") or {}).get("grant_id"))
        await revoke_all_sprite_grants(self.api, self._name(resource))
