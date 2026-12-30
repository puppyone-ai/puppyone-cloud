"""An isolated file host exports its repo only to individually admitted executors."""

from ...port import HOST_EXPORT_COLLABORATION_MODE


def mount_env(host_id: str | None, protocol: str) -> dict[str, str]:
    if not host_id:
        return {}
    return {
        "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
        "PUPPYONE_HOST_EXPORT_PROTOCOL": protocol,
        "PUPPYONE_HOST_EXPORT_TRANSPORT": "sprites_internal",
    }
