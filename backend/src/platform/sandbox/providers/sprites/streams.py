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
    *,
    use_sudo: bool = False,
) -> RuntimeStream:
    """Open one un-decoded binary stream to an in-Sprite relay script.

    Sprites 2 custom OCI images execute as ``root`` without ``sudo``; Sprites 1
    Ubuntu VMs pass ``use_sudo=True`` to elevate via ``sudo -n --``. Closing the
    returned ``RuntimeStream`` explicitly kills the remote exec session via
    ``POST /exec/{session_id}/kill``.
    """
    if service not in SUPPORTED_STREAMS or service not in STREAM_COMMANDS:
        raise ValueError(f"Unsupported Sprites stream service: {service}")
    sprite_name = validate_sprite_name(resource)
    command = list(STREAM_COMMANDS[service])
    if use_sudo:
        if command and command[0] == "node":
            command[0] = "/usr/local/bin/node"
        command = ["sudo", "-n", "--", *command]
    channel = await exec_client.open_bytes(sprite_name, command)
    return channel.as_runtime_stream()
