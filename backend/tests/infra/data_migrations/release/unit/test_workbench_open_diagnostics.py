"""Workbench open timeout diagnostics distinguish platform slowness from app errors (6.5)."""

from __future__ import annotations

import json
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from src.infra.data_migrations.release import acceptance
from src.infra.data_migrations.release.engine import Release
from src.infra.data_migrations.release.plan import Phase, ReleasePlan
from src.infra.data_migrations.release.target import DatabaseTarget


class FakeClock:
    def __init__(self, start: float = 0.0):
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.mark.parametrize(
    "stuck_phase,expected_classification",
    [
        ("allocating", "platform_slow"),
        ("connecting", "platform_slow"),
        ("queued", "application_error"),
        ("initializing", "application_error"),
        ("checking_files", "application_error"),
    ],
)
def test_open_workbench_timeout_records_stuck_phase_and_classification(
    stuck_phase: str, expected_classification: str
) -> None:
    clock = FakeClock()
    seen_params: list[dict | None] = []
    polls = iter(
        [
            {"state": "allocating", "operation": {"pending": True, "phase": stuck_phase, "error": None}},
            {"state": "allocating", "operation": {"pending": True, "phase": stuck_phase, "error": None}},
        ]
    )

    def call(method: str, endpoint: str, **kwargs) -> dict:
        seen_params.append(kwargs.get("params"))
        if method == "POST":
            return {
                "state": "allocating",
                "operation": {"pending": True, "phase": "queued", "error": None},
            }
        clock.advance(120)
        return {"workspace": next(polls)}

    with pytest.raises(acceptance.WorkbenchOpenTimeoutError) as exc_info:
        acceptance.open_workbench(call, "/projects/p1/workbench", clock=clock)

    err = exc_info.value
    assert isinstance(err, TimeoutError)
    assert err.diagnostics["stage"] == "workbench_open"
    assert err.diagnostics["stuck_phase"] == stuck_phase
    assert err.diagnostics["failure_classification"] == expected_classification
    assert err.diagnostics["elapsed_seconds"] == 240.0
    assert err.diagnostics["phases_observed"][0] == "queued"
    assert err.diagnostics["phases_observed"][-1] == stuck_phase
    assert f"stuck_phase={stuck_phase}" in str(err)
    assert f"classification={expected_classification}" in str(err)
    # Long-poll passes since_phase so intermediate phase advances are reported promptly.
    assert seen_params[1] == {"wait_seconds": 20, "since_phase": "queued"}
    assert seen_params[2] == {"wait_seconds": 20, "since_phase": stuck_phase}


@pytest.mark.parametrize(
    "last_phase,error_code,retryable,expected_classification",
    [
        ("allocating", "workbench_start_timeout", True, "platform_slow"),
        ("connecting", "workbench_start_timeout", True, "platform_slow"),
        ("queued", "workbench_provider_capacity", True, "platform_slow"),
        ("allocating", "workbench_provider_capacity", True, "platform_slow"),
        ("queued", "workbench_start_timeout", True, "application_error"),
        ("initializing", "workbench_start_timeout", True, "application_error"),
        ("checking_files", "workbench_start_timeout", True, "application_error"),
        ("allocating", "workbench_provider_authentication", False, "application_error"),
        ("connecting", "workbench_protocol_mismatch", False, "application_error"),
        ("initializing", "workbench_access_denied", False, "application_error"),
        ("checking_files", "workbench_connection_unavailable", True, "application_error"),
    ],
)
def test_open_workbench_failed_operation_preserves_last_active_phase_and_classifies(
    last_phase: str,
    error_code: str,
    retryable: bool,
    expected_classification: str,
) -> None:
    clock = FakeClock()
    steps = iter(
        [
            {"state": "allocating", "operation": {"pending": True, "phase": last_phase, "error": None}},
            {
                "state": "retired",
                "operation": {
                    "pending": False,
                    "phase": "failed",
                    "error": error_code,
                    "retryable": retryable,
                },
            },
        ]
    )

    def call(method: str, endpoint: str, **kwargs) -> dict:
        if method == "POST":
            return {
                "state": "allocating",
                "operation": {"pending": True, "phase": "queued", "error": None},
            }
        clock.advance(15)
        return {"workspace": next(steps)}

    with pytest.raises(acceptance.WorkbenchOpenError) as exc_info:
        acceptance.open_workbench(call, "/projects/p1/workbench", clock=clock)

    err = exc_info.value
    assert isinstance(err, RuntimeError)
    assert err.diagnostics["stuck_phase"] == last_phase
    assert err.diagnostics["operation_phase"] == "failed"
    assert err.diagnostics["operation_error"] == error_code
    assert err.diagnostics["retryable"] is retryable
    assert err.diagnostics["failure_classification"] == expected_classification
    assert err.diagnostics["elapsed_seconds"] == 30.0
    assert err.diagnostics["phases_observed"][-1] == "failed"
    assert last_phase in err.diagnostics["phases_observed"]


def test_open_workbench_non_progressing_operation_classifies_as_application_error() -> None:
    clock = FakeClock()

    def call(method: str, endpoint: str, **kwargs) -> dict:
        assert method == "POST"
        return {
            "state": "allocating",
            "operation": {"pending": False, "phase": "initializing", "error": None},
        }

    with pytest.raises(acceptance.WorkbenchOpenError) as exc_info:
        acceptance.open_workbench(call, "/projects/p1/workbench", clock=clock)

    err = exc_info.value
    assert err.diagnostics["stuck_phase"] == "initializing"
    assert err.diagnostics["failure_classification"] == "application_error"


def test_open_workbench_succeeds_across_all_phases() -> None:
    clock = FakeClock()
    polls = iter(
        [
            {"state": "allocating", "operation": {"pending": True, "phase": "allocating", "error": None}},
            {"state": "allocating", "operation": {"pending": True, "phase": "connecting", "error": None}},
            {"state": "allocating", "operation": {"pending": True, "phase": "initializing", "error": None}},
            {"state": "allocating", "operation": {"pending": True, "phase": "checking_files", "error": None}},
            {
                "id": "wb-1",
                "generation": "gen-1",
                "project_id": "p1",
                "state": "running",
                "operation": {"pending": False, "phase": "ready", "error": None},
            },
        ]
    )

    def call(method: str, endpoint: str, **kwargs) -> dict:
        if method == "POST":
            return {
                "state": "allocating",
                "operation": {"pending": True, "phase": "queued", "error": None},
            }
        clock.advance(5)
        return {"workspace": next(polls)}

    workspace = acceptance.open_workbench(call, "/projects/p1/workbench", clock=clock)
    assert workspace["state"] == "running"
    assert workspace["id"] == "wb-1"


def test_release_engine_and_database_target_persist_sanitized_failure_diagnostics(
    capsys: pytest.CaptureFixture[str],
) -> None:
    checkpoints: list[tuple[str, dict | None]] = []
    finished: list[tuple[str, str]] = []

    target = object.__new__(DatabaseTarget)
    target.journal = SimpleNamespace(
        checkpoint=lambda name, payload=None: checkpoints.append((name, payload)),
        finish=lambda state, phase: finished.append((state, phase)),
    )

    diagnostics = {
        "stage": "workbench_open",
        "stuck_phase": "allocating",
        "failure_classification": "platform_slow",
        "workspace_state": "allocating",
        "operation_phase": "allocating",
        "operation_error": None,
        "retryable": None,
        "elapsed_seconds": 240.0,
        "phases_observed": ["queued", "allocating"],
    }

    class FailingTarget:
        @contextmanager
        def lock(self):
            yield SimpleNamespace(assert_held=lambda: None)

        def begin(self, source, plan):
            return True

        def prepare_build(self, source):
            pass

        def pending(self, phase):
            return False

        def requires_quiescence(self, pending):
            return False

        def prepare_recovery(self):
            pass

        def deferred(self):
            return []

        def checkpoint(self, name, result=None):
            pass

        def quiesce(self):
            return {}

        def backup(self):
            return {}

        def schema(self, phase):
            pass

        def data(self, phase):
            pass

        def verify_database(self):
            pass

        def deploy(self, source):
            pass

        def accept(self):
            raise acceptance.WorkbenchOpenTimeoutError(
                "Acceptance workspace did not start", diagnostics=diagnostics
            )

        def complete(self, source):
            pass

        def fail(self, phase, error_type, diagnostics=None):
            target.fail(phase, error_type, diagnostics=diagnostics)

    plan = ReleasePlan((Phase("expand", "schema", "1"),), "sum", frozenset({"1"}))
    with pytest.raises(acceptance.WorkbenchOpenTimeoutError):
        Release(plan, FailingTarget()).run("a" * 40)

    assert checkpoints == [
        (
            "failure",
            {
                "phase": "acceptance",
                "error_type": "WorkbenchOpenTimeoutError",
                "diagnostics": diagnostics,
            },
        )
    ]
    assert finished == [("failed", "acceptance")]
    printed = json.loads(capsys.readouterr().out.strip())
    assert printed["release_phase"] == "acceptance"
    assert printed["diagnostics"]["stuck_phase"] == "allocating"
    assert printed["diagnostics"]["failure_classification"] == "platform_slow"
