"""Guest environment and service readiness checks."""

from __future__ import annotations

from typing import Any

from ...platforms.linux import LINUX

FILES_SERVICE = "puppyone-files"
MOUNT_SERVICE = "puppyone-mount"
NODE_BIN = "/usr/local/bin/node"
INIT_SCRIPT = LINUX.agent_path("sprites-init.mjs")
MOUNT_SCRIPT = LINUX.agent_path("sprites-mount.mjs")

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
        "PUPPYONE_COMPUTER_ROLE": "personal_executor"
        if getattr(host, "workbench_kind", None) == "personal_agent"
        else "files_only",
    }
    features = tuple(getattr(host, "sandbox_features", ()) or ())
    if features:
        env["PUPPYONE_SANDBOX_FEATURES"] = ",".join(features)
    extra_mount_env = getattr(host, "workspace_mount_env", None) or {}
    for key, value in extra_mount_env.items():
        if key in ALLOWED_MOUNT_ENV_KEYS and isinstance(value, str) and value:
            env[key] = value
    if extra_mount_env.get("PUPPYONE_COMPUTER_ROLE") == "combined":
        if env["PUPPYONE_WORKBENCH_KIND"] != "project_host" or getattr(host, "host_workbench_id", None):
            raise ValueError("Invalid combined role")
        env["PUPPYONE_COMPUTER_ROLE"] = "combined"
    return env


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
    return isinstance(state, dict) and str(state.get("status") or "").lower() in {
        "running",
        "starting",
    }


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
    return isinstance(state, dict) and str(state.get("status") or "").lower() in {
        "stopped",
        "failed",
        "exited",
    }
