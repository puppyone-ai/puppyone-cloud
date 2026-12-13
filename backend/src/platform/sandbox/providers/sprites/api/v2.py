"""Sprites 2 REST endpoint facade (beta-2026-12-01).

All Sprites 2 endpoint paths and request bodies are centralized here so beta
API adjustments stay isolated from domain orchestration modules.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

from .client import SpritesApiClient


def _sprite_path(name: str) -> str:
    return "/v1/sprites/" + quote(name, safe="")


class SpritesV2Api:
    """Typed wrapper over ``SpritesApiClient`` for Sprites 2 resources."""

    def __init__(self, client: SpritesApiClient) -> None:
        self.client = client

    async def close(self) -> None:
        await self.client.close()

    # -- Sprites --------------------------------------------------------------

    async def list_sprites(
        self,
        *,
        max_results: int = 100,
        labels: list[str] | None = None,
        cluster_id: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"max_results": max_results}
        if labels:
            params["label"] = labels
        if cluster_id:
            params["cluster_id"] = cluster_id
        data = await self.client.request("GET", "/v1/sprites", params=params)
        return data if isinstance(data, dict) else {"sprites": []}

    async def get_sprite(self, name: str, *, missing: bool = False) -> dict[str, Any] | None:
        row = await self.client.request("GET", _sprite_path(name), missing=missing)
        if isinstance(row, dict) and isinstance(row.get("data"), dict):
            return row["data"]
        return row

    async def create_sprite(self, payload: dict[str, Any]) -> Any:
        return await self.client.request("POST", "/v1/sprites", json=payload, timeout=300.0)

    async def update_sprite(
        self,
        name: str,
        payload: dict[str, Any],
        *,
        stream: bool = False,
    ) -> Any:
        return await self.client.request("PUT", _sprite_path(name), json=payload, stream=stream)

    async def delete_sprite(self, name: str) -> None:
        await self.client.request("DELETE", _sprite_path(name), missing=True)

    async def start_sprite(self, name: str) -> Any:
        return await self.client.request(
            "POST", _sprite_path(name) + "/start", stream=True, timeout=180.0
        )

    async def stop_sprite(self, name: str) -> Any:
        return await self.client.request("POST", _sprite_path(name) + "/stop", stream=True)

    async def suspend_sprite(self, name: str) -> Any:
        return await self.client.request("POST", _sprite_path(name) + "/suspend", stream=True)

    async def fork_sprite(
        self,
        source_name: str,
        *,
        checkpoint_id: str,
        new_sprite_name: str,
        ephemeral_disk: bool = False,
    ) -> Any:
        return await self.client.request(
            "POST",
            _sprite_path(source_name) + "/fork",
            json={
                "id": checkpoint_id,
                "new_sprite_name": new_sprite_name,
                "ephemeral_disk": ephemeral_disk,
            },
            stream=True,
            timeout=180.0,
        )

    async def delete_cluster(self, cluster_id: str) -> None:
        await self.client.request(
            "DELETE", "/v1/clusters/" + quote(cluster_id, safe=""), missing=True
        )

    # -- Keep-awake leases ----------------------------------------------------

    async def keep_awake(self, name: str, *, duration_ms: int = 300_000) -> Any:
        bounded = max(10_000, min(int(duration_ms), 3_600_000))
        return await self.client.request(
            "POST",
            _sprite_path(name) + "/keep-awake",
            json={"duration_ms": bounded},
        )

    async def release_keep_awake(self, name: str) -> None:
        await self.client.request("DELETE", _sprite_path(name) + "/keep-awake", missing=True)

    # -- Network egress policy & audit ----------------------------------------

    async def get_network_policy(self, name: str) -> dict[str, Any]:
        data = await self.client.request(
            "GET", _sprite_path(name) + "/policy/network", missing=True
        )
        return data if isinstance(data, dict) else {"rules": []}

    async def set_network_policy(self, name: str, rules: list[dict[str, Any]]) -> Any:
        return await self.client.request(
            "POST",
            _sprite_path(name) + "/policy/network",
            json={"rules": rules},
        )

    async def delete_network_policy(self, name: str) -> None:
        await self.client.request("DELETE", _sprite_path(name) + "/policy/network", missing=True)

    async def get_network_audit(self, name: str) -> Any:
        return await self.client.request(
            "GET", _sprite_path(name) + "/policy/network/audit", missing=True
        )

    # -- Managed services -----------------------------------------------------

    async def list_services(self, name: str) -> Any:
        return await self.client.request("GET", _sprite_path(name) + "/services", missing=True)

    async def get_service(self, name: str, service_name: str, *, missing: bool = False) -> Any:
        return await self.client.request(
            "GET",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}",
            missing=missing,
        )

    async def put_service(
        self,
        name: str,
        service_name: str,
        definition: dict[str, Any],
    ) -> Any:
        return await self.client.request(
            "PUT",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}",
            json=definition,
            stream=True,
        )

    async def put_services(self, name: str, services: dict[str, dict[str, Any]]) -> Any:
        return await self.client.request(
            "PUT",
            _sprite_path(name) + "/services",
            json=services,
            stream=True,
        )

    async def start_service(self, name: str, service_name: str) -> Any:
        return await self.client.request(
            "POST",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}/start",
            stream=True,
        )

    async def stop_service(self, name: str, service_name: str) -> Any:
        return await self.client.request(
            "POST",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}/stop",
            stream=True,
            missing=True,
        )

    async def service_logs(self, name: str, service_name: str) -> Any:
        return await self.client.request(
            "GET",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}/logs",
            missing=True,
        )

    # -- Internal service grants & discovery ----------------------------------

    async def create_service_grant(self, payload: dict[str, Any]) -> Any:
        return await self.client.request("POST", "/v1/service-grants", json=payload)

    async def list_service_grants(self, sprite_name: str | None = None) -> list[dict[str, Any]]:
        path = (
            f"{_sprite_path(sprite_name)}/service-grants"
            if sprite_name
            else "/v1/service-grants"
        )
        data = await self.client.request("GET", path, missing=True)
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
        if isinstance(data, dict):
            items = data.get("service_grants") or data.get("grants") or data.get("data") or []
            return [item for item in items if isinstance(item, dict)]
        return []

    async def delete_service_grant(self, service_name: str, grant_id: str) -> None:
        await self.client.request(
            "DELETE",
            f"/v1/service-grants/{quote(service_name, safe='')}/{quote(grant_id, safe='')}",
            missing=True,
        )

    async def discovery(self, name: str) -> dict[str, Any]:
        data = await self.client.request("GET", _sprite_path(name) + "/discovery", missing=True)
        return data if isinstance(data, dict) else {}

    # -- Exec sessions --------------------------------------------------------

    async def list_exec_sessions(self, name: str) -> list[dict[str, Any]]:
        data = await self.client.request("GET", _sprite_path(name) + "/exec", missing=True)
        if isinstance(data, dict):
            sessions = data.get("sessions") or data.get("data") or []
            return [item for item in sessions if isinstance(item, dict)]
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
        return []

    async def kill_exec_session(self, name: str, session_id: str) -> None:
        await self.client.request(
            "POST",
            f"{_sprite_path(name)}/exec/{quote(str(session_id), safe='')}/kill",
            json={"signal": "SIGKILL", "timeout": 1},
            stream=True,
            missing=True,
        )
