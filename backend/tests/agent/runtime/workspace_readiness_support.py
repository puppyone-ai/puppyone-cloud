"""Shared workspace readiness fixture builder."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from src.platform.workspace.lifecycle import WorkbenchLifecycle


def lifecycle(state="paused"):
    row = dict(
        id="workspace",
        user_id="user",
        project_id="project",
        generation="generation",
        compute_epoch=1,
        operation_id="operation",
        open_requested=True,
        state=state,
        open_deadline=(datetime.now(UTC) + timedelta(minutes=1)).isoformat(),
        binding={"provider": "third", "artifact": "pinned"},
        resource=None,
    )
    repository = Mock(
        activity=Mock(return_value=row),
        get=Mock(return_value=row),
        acquire=Mock(return_value={"acquired": True, "workbench": row}),
        begin_open=Mock(return_value={"acquired": True, "workbench": row, "facts": {}}),
    )
    provider = SimpleNamespace(
        name="third",
        capabilities=SimpleNamespace(shared_workspace=True, native_files=True),
        validate=Mock(),
        preflight=AsyncMock(),
        aclose=AsyncMock(),
    )
    service = SimpleNamespace(
        repository=repository,
        authorization=Mock(),
        context=Mock(return_value=({"revision": {}}, object())),
        transport=Mock(),
        filesystem=Mock(),
        billing=SimpleNamespace(detach_session=AsyncMock()),
        channel_factory=Mock(),
        providers=lambda _: provider,
        channels=Mock(),
        check=AsyncMock(),
    )
    return WorkbenchLifecycle(service), row, provider
