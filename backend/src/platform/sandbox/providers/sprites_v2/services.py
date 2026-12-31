from __future__ import annotations

from typing import Any

from ...integrations.sprites.naming import WORKSPACE_SERVICE_NAME, WORKSPACE_TCP_PORT
from ...integrations.sprites.services import (
    FILES_SERVICE,
    INIT_SCRIPT,
    MOUNT_SCRIPT,
    MOUNT_SERVICE,
    NODE_BIN,
    service_env_for_host,
)


def build_services_for_host(host: Any, *, internet_mode: str) -> dict[str, dict[str, Any]]:
    """Build Sprites 2 ``ServiceDefinition`` map for a Host, Personal Agent, or External Agent.

    - ``puppyone-files`` runs ``sprites-init.mjs`` (durable mounts, nftables,
      optional ``/.sprite/api.sock`` mask, ``workbench-files-supervisor.mjs``,
      and boot readiness marker). Screen processes lazy-start on demand via
      ``screen/supervisor.mjs`` — never a permanently running desktop service.
    - Project Host Sprites additionally expose the internal TCP endpoint
      ``workspace`` on port 2222 (no public URL; reachable only via exact
      per-Agent ``ServiceGrant``).
    - Tier 2 Agent Sprites additionally register ``puppyone-mount`` (started
      after mount credentials are provisioned; stopped cleanly on pause).
    """
    env = service_env_for_host(host, internet_mode=internet_mode)
    services: dict[str, dict[str, Any]] = {
        FILES_SERVICE: {
            "description": "PuppyOne workspace init and live file service",
            "desired_state": "running",
            "restart": "always",
            "process": {
                "argv": [NODE_BIN, INIT_SCRIPT],
                "cwd": "/",
                "env": env,
            },
        }
    }
    if env["PUPPYONE_COMPUTER_ROLE"] == "combined":
        if env.get("PUPPYONE_WORKSPACE_MOUNT_MODE") != "local" or env.get("PUPPYONE_PERSIST_HOME") != "1":
            raise ValueError("Combined role requires a persistent local workspace")
        return services
    is_tier2_agent = bool(getattr(host, "host_workbench_id", None))
    if not is_tier2_agent:
        services[WORKSPACE_SERVICE_NAME] = {
            "description": "Internal restricted SSH tunnel endpoint for /workspace/repo export",
            "desired_state": "running",
            "endpoint": {
                "port": WORKSPACE_TCP_PORT,
                "protocol": "tcp",
            },
        }
    else:
        services[MOUNT_SERVICE] = {
            "description": "Supervised /workspace/repo remote mount over Sprites internal TCP",
            "desired_state": "stopped",
            "restart": "on-failure",
            "needs": [FILES_SERVICE],
            "process": {
                "argv": [NODE_BIN, MOUNT_SCRIPT],
                "cwd": "/",
                "env": env,
            },
        }
    return services
