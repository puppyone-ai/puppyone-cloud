"""Single owns its local data paths. No remote export or mount services."""

from collections.abc import Mapping


def bootstrap_env(binding: Mapping, host_id: str | None) -> dict[str, str]:
    if host_id or binding.get("platform", "linux") != "linux":
        raise ValueError("Single requires a standalone Linux project host")
    return {
        "PUPPYONE_COMPUTER_ROLE": "combined",
        "PUPPYONE_WORKSPACE_MOUNT_MODE": "local",
        "PUPPYONE_PERSIST_HOME": "1",
    }
