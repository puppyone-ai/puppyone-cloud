"""Shared wire and ownership invariants. A runtime has exactly one API client pair."""

from __future__ import annotations

import asyncio
from typing import Any

from src.config import settings

from ...errors import WorkerDisconnected, WorkspaceDiskLost
from ...identity import bound_provider, target_id
from ...platforms.linux import LINUX
from ...port import RuntimeConnection, RuntimeStream, RuntimeTransition, resource_identity
from .capacity import create_rate_limiter
from .exec import SpritesExecClient
from .naming import (
    OWNER_LABEL,
    PRODUCT_LABEL,
    environment_label,
    sprite_name,
    validate_sprite_name,
    verify_sprite_ownership,
)
from .streams import open_service_stream

CONTROL_SCRIPT = LINUX.agent_path("sprites-control.py")


class SpriteRuntime:
    name: str
    generation: str
    backend: str
    sudo = False

    @classmethod
    def capabilities_for(cls, *, binding=None, resource=None):
        return cls.capabilities

    def __init__(self, api, exec_client, rate_limiter) -> None:
        self.target_id = target_id(self.name)
        self.api = api
        self.api_client = api.client
        self.exec_client = exec_client or SpritesExecClient(
            api.client.token, api_version=api.client.api_version, kill_session=api.kill_exec_session
        )
        self.rate_limiter = rate_limiter or create_rate_limiter(self.name, self.target_id)

    def _check_resource(self, resource: dict[str, Any]) -> None:
        if (
            bound_provider({"provider": self.name, "target_id": self.target_id}, resource)
            != self.name
        ):
            raise ValueError("Unexpected Sprites provider")

    def validate(self, artifact: str, resource: dict[str, Any] | None = None) -> None:
        if not settings.sprites_token(self.name):
            raise ValueError(f"Missing credentials for {self.name}")
        if resource:
            self._check_resource(resource)
            if resource.get("image_id") not in {None, artifact}:
                raise ValueError("Sprites artifact differs from the persisted binding")
        self.validate_image(artifact, resource)

    def initialize(self, host: Any) -> None:
        host.resource.update(
            resource_id=sprite_name(host.execution_id),
            image_id=host.artifact,
            api_version=self.generation,
            target_id=self.target_id,
            workbench_kind=getattr(host, "workbench_kind", "project_host"),
        )

    def _name(self, resource: dict[str, Any]) -> str:
        self._check_resource(resource)
        return validate_sprite_name(resource)

    async def inspect(
        self,
        resource: dict[str, Any],
        *,
        missing: bool = False,
    ) -> dict[str, Any] | None:
        name = self._name(resource)
        row = await self.api.get_sprite(name, missing=missing)
        if row is None:
            return None
        # A Fly organization can return both generations under either API header.
        if row.get("backend", self.backend) != self.backend:
            raise WorkerDisconnected("Sprite backend differs from its binding")
        verify_sprite_ownership(row, resource)
        return row

    async def _exec_root(
        self,
        resource: dict[str, Any],
        *command: str,
        **kwargs: Any,
    ) -> str:
        name = self._name(resource)
        argv = ["sudo", "-n", "--", *command] if self.sudo else list(command)
        return await self.exec_client.execute(name, argv, **kwargs)

    async def _wait_ready(self, host: Any) -> None:
        await self._exec_root(host.resource, "python3", CONTROL_SCRIPT, "ready", host.artifact)

    async def allocate(self, host: Any) -> None:
        self.validate(host.artifact, host.resource)
        if getattr(host, "restore_point", None):
            raise ValueError("Sprites workspaces cannot restore a legacy Agent snapshot")
        host.resource.update(api_version=self.generation, target_id=self.target_id)
        await self._allocate(host)

    async def resume(self, host: Any) -> None:
        if host.resource.get("allocation_pending"):
            await self.allocate(host)
            return
        await self._start(host)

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
        self._check_resource(resource)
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
        name = self._name(host.resource)
        command = list(host.attached_control_command())
        if self.sudo:
            if command and command[0] == "node":
                command[0] = "/usr/local/bin/node"
            command = ["sudo", "-n", "--", *command]
        host.handle = await self.exec_client.open_text(name, command)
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
        self._check_resource(host.resource)
        await self._prepare_stream(host, service)
        return await open_service_stream(
            self.exec_client,
            host.resource,
            service,
            use_sudo=self.sudo,
        )

    async def send(self, host: Any, data: str, *, timeout: float) -> None:
        async with asyncio.timeout(timeout):
            await host.handle.send(data.encode("utf-8"))

    async def disconnect(self, host: Any) -> None:
        if host.handle:
            channel, host.handle = host.handle, None
            name = self._name(host.resource)
            await self.exec_client.finish(name, channel)

    async def close_channel(self, host: Any) -> None:
        await self.disconnect(host)
        host.connection = None
        await self.aclose()

    async def _prepare_stream(self, host: Any, service: str) -> None:
        pass

    async def aclose(self) -> None:
        await self.api.close()

    async def pause(self, host: Any) -> RuntimeTransition:
        return await self.pause_resource(host)

    async def resolve(self, resource: dict[str, Any]) -> list[dict[str, Any]]:
        row = await self.inspect(resource, missing=True)
        if row is None:
            return []
        return [{**resource, "sprites_id": row["id"]}]

    async def cleanup(self, resource: dict[str, Any]) -> None:
        if await self.inspect(resource, missing=True) is not None:
            name = self._name(resource)
            await self._before_delete(resource)
            await self.api.delete_sprite(name)

    async def _before_delete(self, resource: dict[str, Any]) -> None:
        pass

    async def recreate(self, host: Any) -> None:
        raise WorkspaceDiskLost("The Sprite and its filesystem no longer exist")

    async def destroy_workspace(self, resource: dict[str, Any]) -> None:
        await self.cleanup(resource)

    async def _identity_resource(self, resource_id: str, pool: str):
        if pool != "runtime":
            raise ValueError("Sprites has no legacy Scope Sandbox account")
        resource = {"provider": self.name, "resource_id": resource_id, "target_id": self.target_id}
        name = self._name(resource)
        row = await self.api.get_sprite(name, missing=True)
        if row is not None and (
            row.get("backend") != self.backend
            or not row.get("id")
            or row.get("name") != name
            or not {PRODUCT_LABEL, OWNER_LABEL, environment_label()}.issubset(
                row.get("labels") or []
            )
        ):
            raise PermissionError("Sprite is not an owned workspace")
        return resource, row

    async def destroy_resource(self, resource_id: str, *, pool: str = "runtime") -> None:
        resource, row = await self._identity_resource(resource_id, pool)
        if row is not None:
            await self._before_delete(resource)
            await self.api.delete_sprite(resource_id)

    async def resource_absent(self, resource_id: str, *, pool: str = "runtime") -> bool:
        _, row = await self._identity_resource(resource_id, pool)
        return row is None

    async def find_orphan_sprites(
        self, known_resource_ids: set[str], *, app_env: str | None = None
    ) -> list[dict[str, Any]]:
        required = {PRODUCT_LABEL, environment_label(app_env), OWNER_LABEL}
        orphans = []
        cursor = None
        seen = set()
        while True:
            listing = await self.api.list_sprites(prefix="pw-", continuation_token=cursor)
            for item in listing.get("sprites") or listing.get("data") or []:
                if not isinstance(item, dict) or not required.issubset(item.get("labels") or []):
                    continue
                # The known set belongs to just this adapter. Never infer generation
                # from a shared org, a token or the absence of a database row.
                if item.get("backend") != self.backend:
                    continue
                if item.get("name") and item["name"] not in known_resource_ids:
                    orphans.append(item)
            cursor = (
                listing.get("next_continuation_token")
                or listing.get("continuation_token")
                or (listing.get("pagination") or {}).get("next_page_token")
            )
            if not cursor:
                return orphans
            if cursor in seen:
                raise WorkerDisconnected("Repeated Sprite page token")
            seen.add(cursor)

    def bind_recovery(self, host: Any) -> None:
        raise ValueError("Sprites does not support legacy Agent snapshot recovery")

    def restore_directory(self, recovery: dict[str, Any] | None) -> None:
        if recovery:
            raise ValueError("Sprites does not restore legacy Agent snapshots")
        return None

    async def snapshot(self, host: Any) -> None:
        raise ValueError("Sprites uses retained workspace files, not legacy Agent snapshots")
