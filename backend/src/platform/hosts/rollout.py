"""Account-stable client rollout for personal computers. Never an access grant."""
from zlib import crc32

from src.config import settings


def disabled_for(owner: str) -> frozenset[str]:
    # One cohort across desktop, mobile, web and CLI. Increasing the percentage
    # is monotonic and doesn't reshuffle callers after a gateway restart.
    bucket = crc32(str(owner).lower().encode("utf-8")) % 100
    return frozenset(key for key, percent in settings.HOST_CLIENT_ROLLOUT.items()
                     if bucket >= percent)


def project_catalog(devices: list[dict], disabled: frozenset[str]) -> list[dict]:
    """Narrow the discovery snapshot without mutating persisted or cached grants."""
    if not disabled:
        return devices
    excluded = {wire for module, wire in (("agent", "folder.agent"), ("terminal", "folder.shell"),
                                          ("git", "folder.git")) if module in disabled}
    result = []
    for device in devices:
        if device.get("managed_by") or str(device.get("device_id", "")).startswith("vm:"):
            result.append(device)
            continue
        row = {**device, "client_disabled": sorted(disabled)}
        if "exec" in disabled:
            row.pop("exec_grant", None)
        # A folder is the prerequisite for its project-scoped operations.
        if "files" in disabled:
            row["folders"] = []
        elif excluded:
            row["folders"] = [
                {**folder, "capabilities": [cap for cap in folder.get("capabilities", []) if cap not in excluded]}
                for folder in device.get("folders", [])
            ]
        result.append(row)
    return result
