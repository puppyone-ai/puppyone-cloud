"""Worker modules: machine-only sandbox ownership and bounded diagnostics (Step 15e)."""

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.config import settings
from src.platform.agent.runtime import worker
from src.platform.workspace.lifecycle import pending_snapshot
from src.platform.workspace.sandbox_worker import SandboxModule


@pytest.mark.parametrize(
    ("value", "roles"),
    [
        ("sandbox", {"sandbox"}),
        ("agent,sandbox", {"sandbox"}),
        (" sandbox , agent ", {"sandbox"}),
        ({"sandbox"}, {"sandbox"}),
    ],
)
def test_roles_parse_to_sandbox_only(value, roles):
    """Cloud Pi Run claiming is retired; legacy 'agent,sandbox' env maps cleanly to sandbox."""
    assert worker.worker_roles(value) == frozenset(roles)


@pytest.mark.parametrize("value", ["", "agent", "api", "agent,api", ","])
def test_agent_only_or_unknown_roles_are_rejected(value):
    with pytest.raises(ValueError, match="WORKER_ROLES"):
        worker.worker_roles(value)


def test_settings_validate_roles_and_default_to_sandbox():
    from typing import Annotated

    from pydantic import TypeAdapter, ValidationError

    field = type(settings).model_fields["WORKER_ROLES"]
    roles = TypeAdapter(Annotated[field.annotation, *field.metadata])
    assert field.default == "sandbox"
    assert worker.worker_roles(field.default) == {"sandbox"}
    assert roles.validate_python("sandbox") == "sandbox"
    assert roles.validate_python("agent,sandbox") == "agent,sandbox"
    for invalid in ["api", "agent,sandbox,agent", "agent;sandbox"]:
        with pytest.raises(ValidationError):
            roles.validate_python(invalid)


def test_identity_names_the_sandbox_module_not_deployment_role(monkeypatch):
    monkeypatch.setenv("SERVICE_ROLE", "api")  # A shared local .env.
    identity = worker.worker_identity("sprites_v2", service="worker:sandbox")
    assert identity.service == "worker:sandbox"
    assert identity.provider == "sprites_v2"


def owner_with_lifecycle(served):
    async def serve(*, stop, grace):
        served.set()
        await stop.wait()

    lifecycle = SimpleNamespace(serve=Mock(side_effect=serve), active={}, pending_snapshot=(0, 0.0))
    return SimpleNamespace(reap=AsyncMock(), lifecycle=lifecycle, close=AsyncMock())


@pytest.mark.asyncio
async def test_sandbox_worker_owns_lifecycle_and_reclamation_only(monkeypatch, caplog):
    served = asyncio.Event()
    reclaimed = AsyncMock(return_value=0)
    monkeypatch.setattr(
        "src.platform.access.sessions.reclaim_external_connections",
        reclaimed,
    )
    monkeypatch.setattr(
        worker,
        "build_worker_version_engine_container",
        lambda *, probe=True: SimpleNamespace(),
    )
    monkeypatch.setattr(
        worker,
        "start_process_concurrency",
        lambda: SimpleNamespace(stop=AsyncMock()),
    )
    monkeypatch.setattr(settings, "PROJECT_DELETION_CLEANUP_ENABLED", False)
    owner = owner_with_lifecycle(served)
    stop = asyncio.Event()
    caplog.set_level(logging.INFO, logger=worker.logger.name)
    task = asyncio.create_task(worker.serve(workbench_owner=owner, stop=stop, roles="sandbox"))
    await asyncio.wait_for(served.wait(), 2)
    for _ in range(50):
        if reclaimed.await_count:
            break
        await asyncio.sleep(0.02)
    stop.set()
    await asyncio.wait_for(task, 5)
    owner.reap.assert_awaited()
    reclaimed.assert_awaited()
    assert not hasattr(worker, "serve_agent")
    started = next(r for r in caplog.records if r.getMessage() == "cloud_agent_worker_started")
    assert started.agent_dispatch["roles"] == ["sandbox"]
    assert started.agent_dispatch["service"] == "worker:sandbox"


def test_pending_snapshot_reports_count_and_oldest_age():
    now = datetime.now(UTC)
    rows = [
        {"updated_at": (now - timedelta(seconds=40)).isoformat()},
        {"updated_at": (now - timedelta(seconds=5)).isoformat()},
        {"updated_at": None},
    ]
    count, oldest = pending_snapshot(rows)
    assert count == 3 and 39 <= oldest < 45
    assert pending_snapshot([]) == (0, 0.0)


def test_sandbox_report_is_bounded_and_resets(caplog):
    lifecycle = SimpleNamespace(active={"a": 1}, pending_snapshot=(2, 12.5))
    module = SandboxModule(
        SimpleNamespace(reap=AsyncMock(), lifecycle=lifecycle), pool="default", slow_passes=[]
    )
    module.completed["workbench_maintenance"] = 3
    module.failed["external_connection_reclamation"] = 1
    caplog.set_level(logging.INFO)
    assert module.report() == {
        "module": "sandbox",
        "pool": "default",
        "open_operations_active": 1,
        "open_requests_pending": 2,
        "oldest_open_request_seconds": 12.5,
        "passes_completed": {"workbench_maintenance": 3},
        "passes_failed": {"external_connection_reclamation": 1},
    }
    assert not module.completed and not module.failed


def test_logging_bridge_keeps_dispatch_reports_and_drops_other_extras():
    from loguru import logger as loguru_logger

    from src.utils.logging_setup import InterceptHandler

    captured = []
    sink = loguru_logger.add(lambda message: captured.append(message.record), level="INFO")
    try:
        record = logging.LogRecord("cloud_agent", logging.INFO, __file__, 1, "probe", None, None)
        record.agent_dispatch = {"pool": "default", "roles": ["sandbox"]}
        record.worker_stats = {"module": "sandbox"}
        record.authorization = "must-never-log-this"
        InterceptHandler().emit(record)
    finally:
        loguru_logger.remove(sink)
    extra = captured[-1]["extra"]
    assert extra["agent_dispatch"] == {"pool": "default", "roles": ["sandbox"]}
    assert extra["worker_stats"] == {"module": "sandbox"}
    assert "authorization" not in extra
