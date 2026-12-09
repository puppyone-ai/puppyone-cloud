"""Unit tests for four-state computer-use status computation."""

from __future__ import annotations

from datetime import UTC, datetime

from src.platform.sandbox.provisioning.status import (
    DEFAULT_DESKTOP_ETA_SECONDS,
    computer_use_state,
    desktop_enabled_compat,
    summarize_receipts,
)


def test_computer_use_state_covers_all_four_states_and_cooldowns():
    now = datetime(2026, 12, 8, 10, 20, 0, tzinfo=UTC)

    # Pending plan -> preparing
    pending = computer_use_state(
        {"layers": {"desktop": {"version": 1, "allowed": False, "reason": "pending"}}},
        {},
        now=now,
    )
    assert pending == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS,
        "reason": "pending",
    }
    assert desktop_enabled_compat(pending) is True

    # Not entitled -> not_enabled
    denied = computer_use_state(
        {"layers": {"desktop": {"version": 1, "allowed": False, "reason": "not_entitled"}}},
        {},
        now=now,
    )
    assert denied == {"state": "not_enabled", "eta_seconds": None, "reason": "not_entitled"}
    assert desktop_enabled_compat(denied) is False

    # Deployment disabled -> not_enabled
    disabled = computer_use_state(
        {"layers": {"desktop": {"version": 1, "allowed": False, "reason": "disabled"}}},
        {},
        now=now,
    )
    assert disabled == {"state": "not_enabled", "eta_seconds": None, "reason": "disabled"}

    allowed_plan = {"layers": {"desktop": {"version": 1, "allowed": True, "reason": None}}}

    # Ready receipt matching version -> ready
    ready = computer_use_state(
        allowed_plan,
        {"layers": {"desktop": {"available": 1, "installed": 1, "state": "ready"}}},
        now=now,
    )
    assert ready == {"state": "ready", "eta_seconds": 0, "reason": None}
    assert desktop_enabled_compat(ready) is True

    # Installing receipt -> preparing with countdown ETA
    installing = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "desktop": {
                    "state": "installing",
                    "started_at": "2026-12-08T10:19:00Z",
                }
            }
        },
        now=now,
    )
    assert installing == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS - 60,
        "reason": "installing",
    }
    assert desktop_enabled_compat(installing) is True

    # Failed within 10 minutes -> failed
    failed_recent = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "desktop": {
                    "state": "failed",
                    "finished_at": "2026-12-08T10:15:00Z",
                    "error": "line 1\napt mirror unavailable",
                }
            }
        },
        now=now,
    )
    assert failed_recent == {
        "state": "failed",
        "eta_seconds": None,
        "reason": "apt mirror unavailable",
    }
    assert desktop_enabled_compat(failed_recent) is False

    # Failed > 10 minutes ago -> transitions back to retryable preparing
    failed_aged = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "desktop": {
                    "state": "failed",
                    "finished_at": "2026-12-08T10:09:00Z",
                    "error": "apt mirror unavailable",
                }
            }
        },
        now=now,
    )
    assert failed_aged == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS,
        "reason": "retryable",
    }
    assert desktop_enabled_compat(failed_aged) is True


def test_summarize_receipts_builds_compact_resource_layers_map():
    summary = summarize_receipts(
        {
            "layers": {
                "system-base": {"available": 1, "installed": 1, "state": "ready"},
                "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                "desktop": {"available": 1, "installed": None, "state": "not_installed"},
            },
            "agent_runtime": {"id": "agent-runtime", "version": "sha256:abc", "state": "ready"},
        }
    )
    assert summary == {
        "system-base": {"version": 1, "state": "ready"},
        "computer-use": {"version": 1, "state": "ready"},
        "desktop": {"version": 1, "state": "not_installed"},
        "agent-runtime": {"version": "sha256:abc", "state": "ready"},
    }


def test_windows_computer_use_state_covers_all_four_states():
    """Windows computers resolve desktop status via (platform='windows', feature='desktop') -> windows-desktop."""
    now = datetime(2026, 12, 9, 10, 20, 0, tzinfo=UTC)

    # 1. not_enabled (not_entitled + disabled + missing from plan)
    not_entitled = computer_use_state(
        {"layers": {"windows-desktop": {"version": 1, "allowed": False, "reason": "not_entitled"}}},
        {},
        now=now,
        platform="windows",
    )
    assert not_entitled == {"state": "not_enabled", "eta_seconds": None, "reason": "not_entitled"}
    assert desktop_enabled_compat(not_entitled) is False

    disabled = computer_use_state(
        {"layers": {"windows-desktop": {"version": 1, "allowed": False, "reason": "disabled"}}},
        {},
        now=now,
        platform="windows",
    )
    assert disabled == {"state": "not_enabled", "eta_seconds": None, "reason": "disabled"}

    missing = computer_use_state(
        {"layers": {"windows-system-base": {"version": 1, "allowed": True}}},
        {},
        now=now,
        platform="windows",
    )
    assert missing == {"state": "not_enabled", "eta_seconds": None, "reason": "not_installed"}

    # 2. preparing (pending, installing with ETA, not_installed, aged failed -> retryable)
    pending = computer_use_state(
        {"layers": {"windows-desktop": {"version": 1, "allowed": False, "reason": "pending"}}},
        {},
        now=now,
        platform="windows",
    )
    assert pending == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS,
        "reason": "pending",
    }

    allowed_plan = {"layers": {"windows-desktop": {"version": 1, "allowed": True, "reason": None}}}
    installing = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "windows-desktop": {
                    "state": "installing",
                    "started_at": "2026-12-09T10:19:00Z",
                }
            }
        },
        now=now,
        platform="windows",
    )
    assert installing == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS - 60,
        "reason": "installing",
    }
    assert desktop_enabled_compat(installing) is True

    # 3. failed (recent failure within cooldown)
    failed = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "windows-desktop": {
                    "state": "failed",
                    "finished_at": "2026-12-09T10:17:00Z",
                    "error": "checksum mismatch",
                }
            }
        },
        now=now,
        platform="windows",
    )
    assert failed == {"state": "failed", "eta_seconds": None, "reason": "checksum mismatch"}
    assert desktop_enabled_compat(failed) is False

    # Failed past cooldown -> preparing (retryable)
    retryable = computer_use_state(
        allowed_plan,
        {
            "layers": {
                "windows-desktop": {
                    "state": "failed",
                    "finished_at": "2026-12-09T10:05:00Z",
                    "error": "checksum mismatch",
                }
            }
        },
        now=now,
        platform="windows",
    )
    assert retryable == {
        "state": "preparing",
        "eta_seconds": DEFAULT_DESKTOP_ETA_SECONDS,
        "reason": "retryable",
    }

    # 4. ready (both explicit platform='windows' and auto-inferred from plan)
    ready_receipts = {
        "layers": {"windows-desktop": {"available": 1, "installed": 1, "state": "ready"}}
    }
    ready = computer_use_state(allowed_plan, ready_receipts, now=now, platform="windows")
    assert ready == {"state": "ready", "eta_seconds": 0, "reason": None}
    assert desktop_enabled_compat(ready) is True
    assert computer_use_state(allowed_plan, ready_receipts, now=now) == ready
