"""Identity and deadline checks shared by the opening and recovery paths."""

from datetime import UTC, datetime


def _future_deadline(raw, now):
    try:
        return datetime.fromisoformat(raw) > now
    except (TypeError, ValueError):
        return False


def awaiting_files(row):
    now = datetime.now(UTC)
    return bool(
        row
        and row.get("state") in {"allocating", "resuming"}
        and row.get("open_requested")
        and row.get("operation_phase") == "checking_files"
        and not row.get("operation_error")
        and all(_future_deadline(row.get(key), now) for key in ("open_deadline", "operation_until"))
    )


def same_opening(expected, current):
    """A second lease can open the same generation after the first times out."""
    return (
        same_runtime(expected, current)
        and expected.get("operation_id") == current.get("operation_id")
        and awaiting_files(current)
    )


def operation_trace(row):
    """Only stable correlation fields. Never include credentials, URLs or command data."""
    binding = row.get("binding") or {}
    return {
        "workbench_id": row.get("id"),
        "generation": row.get("generation"),
        "compute_epoch": row.get("compute_epoch"),
        "operation_id": row.get("operation_id"),
        "deployment": row.get("sandbox_deployment") or binding.get("deployment"),
        "provider": binding.get("provider"),
    }


def same_runtime(left, right):
    return bool(right) and all(
        left.get(key) == right.get(key)
        for key in (
            "id",
            "user_id",
            "project_id",
            "generation",
            "compute_epoch",
            "sandbox_deployment",
            "binding",
            "resource",
        )
    )
