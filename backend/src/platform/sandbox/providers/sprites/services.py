"""Sprites 2 managed service definitions (files, host TCP export, and agent mount)."""

from __future__ import annotations

from typing import Any

from .naming import WORKSPACE_SERVICE_NAME, WORKSPACE_TCP_PORT

FILES_SERVICE = "puppyone-files"
MOUNT_SERVICE = "puppyone-mount"
NODE_BIN = "/usr/local/bin/node"
INIT_SCRIPT = "/opt/puppyone-agent/sprites-init.mjs"
MOUNT_SCRIPT = "/opt/puppyone-agent/sprites-mount.mjs"

ALLOWED_MOUNT_ENV_KEYS = frozenset(
    {
        "PUPPYONE_WORKSPACE_MOUNT_MODE",
        "PUPPYONE_HOST_EXPORT_PROTOCOL",
        "PUPPYONE_HOST_EXPORT_TARGET",
        "PUPPYONE_PERSIST_HOME",
        "PUPPYONE_JUICEFS_SCHEMA",
        "PUPPYONE_JUICEFS_META_URL_FILE",
    }
)


def service_env_for_host(host: Any, *, internet_mode: str) -> dict[str, str]:
    """Non-secret runtime environment for ``sprites-init.mjs``."""
    env: dict[str, str] = {
        "HOME": "/home/node",
        "NODE_ENV": "production",
        "PUPPYONE_WORKBENCH_KIND": str(getattr(host, "workbench_kind", "project_host")),
        "PUPPYONE_TASK_INTERNET": internet_mode,
        "PUPPYONE_SANDBOX_PROVIDER": "sprites",
    }
    features = tuple(getattr(host, "sandbox_features", ()) or ())
    if features:
        env["PUPPYONE_SANDBOX_FEATURES"] = ",".join(features)
    extra_mount_env = getattr(host, "workspace_mount_env", None) or {}
    for key, value in extra_mount_env.items():
        if key in ALLOWED_MOUNT_ENV_KEYS and isinstance(value, str) and value:
            env[key] = value
    return env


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


def build_v1_files_service(host: Any, *, internet_mode: str) -> dict[str, Any]:
    """Build Sprites 1.0 ``ServiceRequest`` (``{cmd, args, dir, env}``) for single-host boot.

    Passes non-secret ``PUPPYONE_*`` variables explicitly through ``/usr/bin/env``
    after ``sudo -n --`` because Ubuntu's default ``sudoers`` ``env_reset`` strips
    inherited process environment variables before invoking ``sprites-init.mjs``.
    """
    env = service_env_for_host(host, internet_mode=internet_mode)
    env["PUPPYONE_PERSIST_HOME"] = "1"
    env["PUPPYONE_SPRITES_API_VERSION"] = "v1"
    if not env.get("PUPPYONE_SANDBOX_FEATURES"):
        env["PUPPYONE_SANDBOX_FEATURES"] = "desktop,screen_stream,browser"
    env_args = [f"{key}={value}" for key, value in sorted(env.items())]
    return {
        "cmd": "sudo",
        "args": ["-n", "--", "/usr/bin/env", *env_args, NODE_BIN, INIT_SCRIPT],
        "dir": "/",
        "env": env,
    }


def service_is_running(service_status: dict[str, Any] | None) -> bool:
    if not isinstance(service_status, dict):
        return False
    runtime = service_status.get("runtime")
    if isinstance(runtime, dict):
        if runtime.get("running") is True:
            return True
        status = str(runtime.get("status") or "").lower()
        if status in {"running", "starting"}:
            return True
    state = service_status.get("state")
    if isinstance(state, dict):
        if str(state.get("status") or "").lower() in {"running", "starting"}:
            return True
    return False


def service_is_stopped(service_status: dict[str, Any] | None) -> bool:
    if not isinstance(service_status, dict):
        return True
    runtime = service_status.get("runtime")
    if isinstance(runtime, dict):
        if runtime.get("running") is False:
            return True
        status = str(runtime.get("status") or "").lower()
        if status in {"stopped", "failed", "exited"}:
            return True
    state = service_status.get("state")
    if isinstance(state, dict):
        if str(state.get("status") or "").lower() in {"stopped", "failed", "exited"}:
            return True
    return False
