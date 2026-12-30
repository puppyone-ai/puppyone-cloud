"""The runtime handshake is shared by every sandbox provider."""

# Owned by the sandbox layer; re-exported for existing callers.
from src.platform.sandbox import WorkspaceUnavailable

__all__ = ["FILE_PROTOCOL", "REQUIRED_CAPABILITIES", "RUNTIME_PROTOCOL", "WorkspaceUnavailable",
           "validate_runtime"]

RUNTIME_PROTOCOL = 1
FILE_PROTOCOL = 1
REQUIRED_CAPABILITIES = {"workspace_lifecycle", "native_files", "file_watch"}


def validate_runtime(value):
    import re

    if (
        not isinstance(value, dict)
        or type(value.get("runtime_protocol")) is not int
        or value["runtime_protocol"] != RUNTIME_PROTOCOL
        or type(value.get("file_protocol")) is not int
        or value["file_protocol"] != FILE_PROTOCOL
        or not isinstance(value.get("capabilities"), list)
        or not all(isinstance(item, str) for item in value["capabilities"])
        or not REQUIRED_CAPABILITIES.issubset(value["capabilities"])
        or not isinstance(value.get("build_id"), str)
        or not re.fullmatch(r"[a-f0-9]{64}", value.get("build_id", ""))
    ):
        raise WorkspaceUnavailable("workbench_protocol_mismatch")
    return value
