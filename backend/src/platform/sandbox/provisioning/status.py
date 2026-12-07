"""Four-state computer-use status computation and Agent prompt notes.

Mirrors ``backend/agent-worker/layers/state.mjs`` and
``backend/agent-worker/screen/supervisor.mjs`` so backend and in-VM views agree
exactly on ``ready``, ``preparing``, ``failed``, and ``not_enabled``.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

# Calibrated from P0 empirical Sprites 1.0 Ubuntu 26.04.1 measurement (263.9s).
DEFAULT_DESKTOP_ETA_SECONDS = 265
FAILED_RETRY_SECONDS = 600  # 10 minutes -> transitions back to retryable

COMPUTER_USE_PROMPT = "\n".join(
    [
        "This Cloud Computer has a live X11 desktop on DISPLAY=:1 that the user can watch in real time.",
        "Prefer the local `cua-driver` pure CLI (no MCP) against the supervised daemon for accessibility-first GUI and Chromium CDP control:",
        "- Discover & observe: `cua-driver call list_windows '{}'`, `cua-driver call get_window_state '{\"pid\":<pid>,\"window_id\":<id>}'`, `cua-driver call get_desktop_state '{}' --screenshot-out-file /tmp/puppyone-screen.png`.",
        '- Chromium web pages (CDP on 127.0.0.1:9222): `browser_prepare` (`strategy:{"kind":"existing_profile"}`) -> `get_browser_state` (bind with `pid`+`window_id`, then snapshot with `target_id`+`tab_id`+`snapshot_format:"semantic_v2"`) -> `browser_click` (`delivery_mode:"foreground"`).',
        '- Act & verify: `cua-driver call click \'{"pid":<pid>,"element_token":"..."}\'`, `cua-driver call run_steps ...`, `cua-driver call verify_state ...`, `cua-driver describe <tool>`.',
        "Fallback lightweight CLI: `puppyone-desktop` (`open <url>`, `screenshot`, `click`, `type`, `key`, `scroll`, `drag`, `status`).",
    ]
)

COMPUTER_USE_FAILED_PROMPT = (
    "Computer use is temporarily unavailable here (desktop setup failed). "
    "If the user asks for it, say so; do not call cua-driver."
)

COMPUTER_USE_NOT_ENABLED_PROMPT = (
    "Computer use (desktop, screenshots, browser control) is not enabled for this project. "
    "If the user asks for it, tell them it needs a plan with the Cloud Computer desktop."
)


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


def _extract_desktop_receipt(receipts: Mapping[str, Any] | None) -> Mapping[str, Any] | None:
    if not isinstance(receipts, Mapping):
        return None
    layers_map = receipts.get("layers")
    if isinstance(layers_map, Mapping):
        entry = layers_map.get("desktop")
        return entry if isinstance(entry, Mapping) else None
    entry = receipts.get("desktop")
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
    default_eta_seconds: int = DEFAULT_DESKTOP_ETA_SECONDS,
    retry_after_seconds: int = FAILED_RETRY_SECONDS,
) -> dict[str, Any]:
    """Compute ``{"state", "eta_seconds", "reason"}`` in ``{ready, preparing, failed, not_enabled}``."""
    plan_layers = (plan or {}).get("layers") if isinstance(plan, Mapping) else None
    desktop_plan = (
        plan_layers.get("desktop")
        if isinstance(plan_layers, Mapping) and isinstance(plan_layers.get("desktop"), Mapping)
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

    receipt = _extract_desktop_receipt(receipts)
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


def agent_note(state: Mapping[str, Any] | None) -> str | None:
    """Return the exact Agent system-prompt note for one four-state computer-use dict."""
    if not isinstance(state, Mapping):
        return None
    kind = state.get("state")
    if kind == "ready":
        return COMPUTER_USE_PROMPT
    if kind == "preparing":
        raw_eta = state.get("eta_seconds")
        eta = (
            round(raw_eta)
            if isinstance(raw_eta, (int, float)) and raw_eta > 0
            else DEFAULT_DESKTOP_ETA_SECONDS
        )
        return (
            f"The desktop for computer use is being prepared on this cloud computer (about {eta} s). "
            "You can start other work; cua-driver commands will wait for it or tell you to retry."
            f"\n\n{COMPUTER_USE_PROMPT}"
        )
    if kind == "failed":
        return COMPUTER_USE_FAILED_PROMPT
    if kind == "not_enabled":
        return COMPUTER_USE_NOT_ENABLED_PROMPT
    return None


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
