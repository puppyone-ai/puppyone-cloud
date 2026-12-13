"""Compatibility shim re-exporting Level 5 Sprites REST/WS transport primitives."""

from __future__ import annotations

from typing import Any

from .api.client import API_BASE as API
from .api.client import SpritesApiClient
from .api.exec import CHUNK_SIZE as CHUNK
from .api.exec import ByteExecChannel, SpritesExecClient
from .api.exec import TextExecChannel as ExecChannel


class SpritesTransport:
    """Thin facade combining ``SpritesApiClient`` and ``SpritesExecClient``."""

    def __init__(self, token: str, *, client=None, connector=None, api_version: str = "2026-12-01"):
        self.token = token
        self.api = SpritesApiClient(token, api_version=api_version, client=client)
        exec_kwargs: dict[str, Any] = {
            "api_version": api_version,
            "kill_session": self._kill_session,
        }
        if connector is not None:
            exec_kwargs["connector"] = connector
        self.exec = SpritesExecClient(token, **exec_kwargs)

    async def _kill_session(self, name: str, session_id: str) -> None:
        await self.api.request(
            "POST",
            f"/v1/sprites/{name}/exec/{session_id}/kill",
            json={"signal": "SIGKILL", "timeout": 1},
            stream=True,
            missing=True,
        )

    async def request(self, method: str, path: str, **kwargs: Any) -> Any:
        return await self.api.request(method, path, **kwargs)

    async def open(self, name: str, command: list[str]) -> ExecChannel:
        return await self.exec.open_text(name, command)

    async def open_bytes(self, name: str, command: list[str]) -> ByteExecChannel:
        return await self.exec.open_bytes(name, command)

    async def execute(self, name: str, command: list[str], **kwargs: Any) -> str:
        return await self.exec.execute(name, command, **kwargs)

    async def finish(self, name: str, channel: ExecChannel) -> None:
        await self.exec.finish(name, channel)

    async def close(self) -> None:
        await self.api.close()


__all__ = ["API", "CHUNK", "ByteExecChannel", "ExecChannel", "SpritesTransport"]
