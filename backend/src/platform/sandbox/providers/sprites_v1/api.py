"""Unversioned Sprites 1 endpoints and verified worker bundle loader.

The registry selects this adapter before a request is built. V1 clients omit
the version header and receive only the credentials of their own organization.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Any
from urllib.parse import quote

from src.config import settings

from ...integrations.sprites.client import SpritesApiClient

MAX_BUNDLE_BYTES = 256 * 1024 * 1024
DEFAULT_BAKED_BUNDLE_PATH = Path("/opt/runtime/worker.tar.gz")
DEFAULT_BAKED_SHA256_PATH = Path("/opt/runtime/worker.sha256")
SHA256_HEX_RE = re.compile(r"[0-9a-f]{64}\Z")


def _sprite_path(name: str) -> str:
    return "/v1/sprites/" + quote(name, safe="")


def resolved_v1_bundle_path() -> str:
    """Return configured Sprites 1 bundle path, falling back to the image-baked bundle."""
    configured = (settings.CLOUD_AGENT_SPRITES_BUNDLE or "").strip()
    if configured:
        return configured
    if DEFAULT_BAKED_BUNDLE_PATH.is_file():
        return str(DEFAULT_BAKED_BUNDLE_PATH)
    return ""


def resolved_v1_bundle_sha256() -> str:
    """Return pinned 64-hex SHA256 digest for the Sprites 1 worker bundle."""
    configured = (settings.CLOUD_AGENT_SPRITES_SHA256 or "").strip().lower()
    if configured:
        return configured
    if (
        not (settings.CLOUD_AGENT_SPRITES_BUNDLE or "").strip()
        and DEFAULT_BAKED_BUNDLE_PATH.is_file()
        and DEFAULT_BAKED_SHA256_PATH.is_file()
    ):
        digest = DEFAULT_BAKED_SHA256_PATH.read_text(encoding="utf-8").strip().lower()
        if SHA256_HEX_RE.fullmatch(digest):
            return digest
    return ""


def load_legacy_bundle(artifact: str) -> bytes:
    """Verify and read the pinned Sprites 1 local worker bundle."""
    bundle_path = resolved_v1_bundle_path()
    path = Path(bundle_path)
    if not bundle_path or not path.is_file() or path.stat().st_size > MAX_BUNDLE_BYTES:
        raise ValueError("Sprites requires a worker bundle of at most 256 MiB")
    with path.open("rb") as stream:
        data = stream.read(MAX_BUNDLE_BYTES + 1)
    if len(data) > MAX_BUNDLE_BYTES:
        raise ValueError("Sprites worker bundle exceeds 256 MiB")
    if "sha256:" + hashlib.sha256(data).hexdigest() != artifact:
        raise ValueError("Sprites worker bundle digest mismatch")
    return data


class SpritesV1Api:
    """Typed wrapper over ``SpritesApiClient`` for Sprites 1.0 endpoints."""

    def __init__(self, client: SpritesApiClient) -> None:
        self.client = client

    async def close(self) -> None:
        await self.client.close()

    # -- Sprites --------------------------------------------------------------

    async def list_sprites(
        self,
        *,
        max_results: int = 100,
        prefix: str | None = None,
        continuation_token: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"max_results": max_results}
        if continuation_token:
            params["continuation_token"] = continuation_token
        if prefix:
            params["prefix"] = prefix
        data = await self.client.request("GET", "/v1/sprites", params=params)
        return data if isinstance(data, dict) else {"sprites": []}

    async def get_sprite(self, name: str, *, missing: bool = False) -> dict[str, Any] | None:
        row = await self.client.request("GET", _sprite_path(name), missing=missing)
        if isinstance(row, dict) and isinstance(row.get("data"), dict):
            return row["data"]
        return row

    async def create_sprite(self, payload: dict[str, Any]) -> Any:
        # Sprites 1 CreateSpriteRequest accepts only v1 schema keys.
        allowed = {"name", "labels", "runtime", "start", "url_settings", "wait_for_capacity"}
        body = {k: v for k, v in payload.items() if k in allowed and v is not None}
        return await self.client.request("POST", "/v1/sprites", json=body, timeout=300.0)

    async def delete_sprite(self, name: str) -> None:
        await self.client.request("DELETE", _sprite_path(name), missing=True)

    # -- Network egress policy ------------------------------------------------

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

    # -- Managed services (Sprites 1 cmd/args schema) -------------------------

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
            params={"duration": "1s"},
            json=definition,
            stream=True,
        )

    async def start_service(self, name: str, service_name: str) -> Any:
        return await self.client.request(
            "POST",
            f"{_sprite_path(name)}/services/{quote(service_name, safe='')}/start",
            params={"duration": "1s"},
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

    # -- Checkpoints ----------------------------------------------------------

    async def create_checkpoint(self, name: str, *, comment: str | None = None) -> Any:
        body = {"comment": comment} if comment else {}
        return await self.client.request(
            "POST",
            _sprite_path(name) + "/checkpoint",
            json=body,
            stream=True,
            timeout=180.0,
        )
