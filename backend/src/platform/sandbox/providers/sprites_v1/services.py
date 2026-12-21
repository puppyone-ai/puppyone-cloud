from __future__ import annotations

from typing import Any

from ...integrations.sprites.services import INIT_SCRIPT, NODE_BIN, service_env_for_host


def build_v1_files_service(host: Any, *, internet_mode: str) -> dict[str, Any]:
    """Build Sprites 1.0 ``ServiceRequest`` (``{cmd, args, dir, env}``) for single-host boot.

    Passes non-secret ``PUPPYONE_*`` variables explicitly through ``/usr/bin/env``
    after ``sudo -n --`` because Ubuntu's default ``sudoers`` ``env_reset`` strips
    inherited process environment variables before invoking ``sprites-init.mjs``.
    """
    env = service_env_for_host(host, internet_mode=internet_mode)
    env["PUPPYONE_PERSIST_HOME"] = "1"
    env["PUPPYONE_SPRITES_API_VERSION"] = "v1"
    if env["PUPPYONE_WORKBENCH_KIND"] == "project_host":
        env["PUPPYONE_COMPUTER_ROLE"] = "combined"
    if not env.get("PUPPYONE_SANDBOX_FEATURES"):
        env["PUPPYONE_SANDBOX_FEATURES"] = "desktop,screen_stream,browser"
    env_args = [f"{key}={value}" for key, value in sorted(env.items())]
    return {
        "cmd": "sudo",
        "args": ["-n", "--", "/usr/bin/env", *env_args, NODE_BIN, INIT_SCRIPT],
        "dir": "/",
        "env": env,
    }
