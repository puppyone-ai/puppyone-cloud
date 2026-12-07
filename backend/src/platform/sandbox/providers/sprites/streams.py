"""In-machine binary streams (screen, screen_signal, agent_exec) over Sprites 2 exec."""

from __future__ import annotations

from typing import Any

from src.platform.sandbox.port import STREAM_COMMANDS, RuntimeStream

from .api.exec import SpritesExecClient
from .naming import validate_sprite_name

SUPPORTED_STREAMS = frozenset({"screen", "screen_signal", "agent_exec"})


async def open_service_stream(
    exec_client: SpritesExecClient,
    resource: dict[str, Any],
    service: str,
) -> RuntimeStream:
    """Open one un-decoded binary stream to an in-Sprite relay script.

    Custom OCI images execute as ``root`` without ``sudo``; relays run directly
    and closing the returned ``RuntimeStream`` explicitly kills the remote exec
    session via ``POST /exec/{session_id}/kill``.
    """
    if service not in SUPPORTED_STREAMS or service not in STREAM_COMMANDS:
        raise ValueError(f"Unsupported Sprites stream service: {service}")
    sprite_name = validate_sprite_name(resource)
    channel = await exec_client.open_bytes(sprite_name, list(STREAM_COMMANDS[service]))
    return channel.as_runtime_stream()
