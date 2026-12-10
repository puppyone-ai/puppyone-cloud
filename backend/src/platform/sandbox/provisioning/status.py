"""Four-state computer-use status computation.

Mirrors ``backend/agent-worker/layers/state.mjs`` so backend and in-VM views
agree exactly on ``ready``, ``preparing``, ``failed``, and ``not_enabled``. The
text an Agent sees for each state lives only in ``screen/supervisor.mjs``.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from ..platforms import LEGACY_PLATFORM
from .layers import desktop_layer_id, load_layers

# Calibrated from P0 empirical Sprites 1.0 Ubuntu 26.04.1 measurement (263.9s).
DEFAULT_DESKTOP_ETA_SECONDS = 265
FAILED_RETRY_SECONDS = 600  # 10 minutes -> transitions back to retryable


def _now_ts(now: datetime | float | int | None) -> float:
    if now is None:
        return datetime.now(UTC).timestamp()
    if isinstance(now, datetime):
        dt = now if now.tzinfo is not None else now.replace(tzinfo=UTC)
        return dt.timestamp()
    return float(now)


def _parse_iso_ts(value: Any) -> float | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.timestamp()


def _resolve_desktop_layer_id(
    plan: Mapping[str, Any] | None,
    platform: str | None = None,
) -> str:
    """Resolve the background desktop layer ID for ``platform`` or infer it from ``plan``."""
    if platform is not None:
        resolved = desktop_layer_id(platform)
        if resolved:
            return resolved
    plan_layers = (plan or {}).get("layers") if isinstance(plan, Mapping) else None
    if isinstance(plan_layers, Mapping):
        for layer_id, layer in load_layers().items():
            if (
                layer.feature == "desktop"
                and layer.when == "background"
                and layer_id in plan_layers
            ):
                return layer_id
    return desktop_layer_id(LEGACY_PLATFORM) or "desktop"


def _extract_desktop_receipt(
    receipts: Mapping[str, Any] | None,
    layer_id: str,
) -> Mapping[str, Any] | None:
    if not isinstance(receipts, Mapping):
        return None
    layers_map = receipts.get("layers")
    if isinstance(layers_map, Mapping):
        entry = layers_map.get(layer_id)
        return entry if isinstance(entry, Mapping) else None
    entry = receipts.get(layer_id)
    return entry if isinstance(entry, Mapping) else None


def _first_error_line(error: Any, fallback: str = "install_failed") -> str:
    if not isinstance(error, str) or not error.strip():
        return fallback
    lines = [line.strip() for line in error.splitlines() if line.strip()]
    return (lines[-1] if lines else fallback)[:200]


def computer_use_state(
    plan: Mapping[str, Any] | None,
    receipts: Mapping[str, Any] | None,
    now: datetime | float | int | None = None,
    *,
    platform: str | None = None,
    default_eta_seconds: int = DEFAULT_DESKTOP_ETA_SECONDS,
    retry_after_seconds: int = FAILED_RETRY_SECONDS,
) -> dict[str, Any]:
    """Compute ``{"state", "eta_seconds", "reason"}`` in ``{ready, preparing, failed, not_enabled}``."""
    target_layer_id = _resolve_desktop_layer_id(plan, platform=platform)
    plan_layers = (plan or {}).get("layers") if isinstance(plan, Mapping) else None
    desktop_plan = (
        plan_layers.get(target_layer_id)
        if isinstance(plan_layers, Mapping)
        and isinstance(plan_layers.get(target_layer_id), Mapping)
        else None
    )

    if desktop_plan is None:
        return {"state": "not_enabled", "eta_seconds": None, "reason": "not_installed"}

    if desktop_plan.get("allowed") is not True:
        reason = desktop_plan.get("reason")
        if reason == "pending":
            return {"state": "preparing", "eta_seconds": default_eta_seconds, "reason": "pending"}
        return {
            "state": "not_enabled",
            "eta_seconds": None,
            "reason": reason or "not_enabled",
        }

    receipt = _extract_desktop_receipt(receipts, target_layer_id)
    target_version = (
        desktop_plan["version"]
        if isinstance(desktop_plan.get("version"), int)
        and not isinstance(desktop_plan.get("version"), bool)
        else 1
    )

    if receipt is not None:
        state = receipt.get("state")
        installed_version = receipt.get("installed")
        if installed_version is None:
            installed_version = receipt.get("version")
        if (
            state == "ready"
            and isinstance(installed_version, int)
            and installed_version >= target_version
        ):
            return {"state": "ready", "eta_seconds": 0, "reason": None}

        now_s = _now_ts(now)
        if state == "installing":
            started_s = _parse_iso_ts(receipt.get("started_at"))
            if started_s is not None:
                elapsed = max(0.0, now_s - started_s)
                eta = max(5, round(default_eta_seconds - elapsed))
            else:
                eta = default_eta_seconds
            return {"state": "preparing", "eta_seconds": eta, "reason": "installing"}

        if state == "failed":
            failed_s = _parse_iso_ts(receipt.get("finished_at")) or _parse_iso_ts(
                receipt.get("started_at")
            )
            if failed_s is not None and (now_s - failed_s) >= retry_after_seconds:
                return {
                    "state": "preparing",
                    "eta_seconds": default_eta_seconds,
                    "reason": "retryable",
                }
            return {
                "state": "failed",
                "eta_seconds": None,
                "reason": receipt.get("reason")
                or _first_error_line(receipt.get("error"), "install_failed"),
            }

    return {"state": "preparing", "eta_seconds": default_eta_seconds, "reason": "not_installed"}


def desktop_enabled_compat(state: Mapping[str, Any] | None) -> bool:
    """Backward-compatible boolean ``desktop_enabled`` for older ``loop.mjs`` workers."""
    return isinstance(state, Mapping) and state.get("state") in {"ready", "preparing"}


def summarize_receipts(status_payload: Mapping[str, Any] | None) -> dict[str, dict[str, Any]]:
    """Build compact ``cloud_workbenches.resource['layers']`` summary from ``run.mjs status``."""
    if not isinstance(status_payload, Mapping):
        return {}
    layers_map = status_payload.get("layers")
    summary: dict[str, dict[str, Any]] = {}
    if isinstance(layers_map, Mapping):
        for layer_id, entry in sorted(layers_map.items()):
            if not isinstance(entry, Mapping):
                continue
            version = entry.get("installed")
            if version is None:
                version = entry.get("receipt_version")
            if version is None:
                version = entry.get("available")
            summary[str(layer_id)] = {
                "version": version,
                "state": str(entry.get("state") or "not_installed"),
            }
    agent_runtime = status_payload.get("agent_runtime")
    if isinstance(agent_runtime, Mapping) and agent_runtime.get("version"):
        summary["agent-runtime"] = {
            "version": agent_runtime["version"],
            "state": str(agent_runtime.get("state") or "ready"),
        }
    return summary
