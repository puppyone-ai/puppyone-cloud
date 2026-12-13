"""Native Sprites 2 keep-awake lease helpers."""

from __future__ import annotations

from .api.v2 import SpritesV2Api

DEFAULT_KEEP_AWAKE_MS = 300_000  # 5 minutes, renewed by the workspace reaper.


async def renew_keep_awake(
    v2: SpritesV2Api,
    sprite_name: str,
    *,
    duration_ms: int = DEFAULT_KEEP_AWAKE_MS,
) -> None:
    await v2.keep_awake(sprite_name, duration_ms=duration_ms)


async def release_keep_awake(v2: SpritesV2Api, sprite_name: str) -> None:
    await v2.release_keep_awake(sprite_name)
