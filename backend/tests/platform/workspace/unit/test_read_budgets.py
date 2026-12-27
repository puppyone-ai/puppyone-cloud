"""Count calls at repository boundaries for steady-state reads."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import pytest
from fastapi import Response

from src.platform.access.adapters.api.workbench_router import status
from src.platform.authorization.repository import AuthorizationRepository
from src.platform.authorization.service import AuthorizationService
from src.platform.workspace.repository import WorkbenchRepository
from src.platform.workspace.service import WorkbenchService
from src.shared_types.grants import ProjectAction


def service_for(db):
    return WorkbenchService(
        None,
        None,
        None,
        repository=WorkbenchRepository(db),
        authorization=AuthorizationService(AuthorizationRepository(db)),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("exists", [True, False])
@pytest.mark.parametrize("light", [True, False])
async def test_short_status_reads_context_once(exists, light):
    db = Mock()
    row = dict(
        id="w",
        project_id="p",
        user_id="u",
        state="running",
        generation="g",
        target_ref="refs/heads/main",
    )
    db.rpc.return_value.execute.return_value.data = dict(
        facts=dict(
            project_id="p",
            org_id="org",
            visibility="org",
            org_role="owner",
            project_role=None,
            project_member_org_id=None,
        ),
        workbench=row if exists else None,
        revision=1,
    )
    service = service_for(db)
    service.desktop_entitled = AsyncMock(return_value=(True, ""))
    service.project_collab_mode = AsyncMock(return_value=None)
    service.personal_agent_sandbox_row = AsyncMock(return_value=None)
    response = Response()
    kwargs = {"status_only": True} if light else {}
    result = await status("p", response, 0, None, SimpleNamespace(user_id="u"), service, **kwargs)
    db.rpc.assert_called_once_with("cloud_workbench_context", {"p_user": "u", "p_project": "p"})
    db.rpc.return_value.execute.assert_called_once_with()
    db.table.assert_not_called()
    assert response.headers["Cache-Control"] == "no-store"
    if light or not exists:
        service.desktop_entitled.assert_not_awaited()
        service.project_collab_mode.assert_not_awaited()
        service.personal_agent_sandbox_row.assert_not_awaited()
    else:
        service.desktop_entitled.assert_awaited_once_with("u", "org")
        assert result["workspace"]["sandbox"]["desktop_entitled"] is True
    if not exists:
        assert result == {"workspace": None}
    elif light:
        assert "sandbox" not in result["workspace"]
        assert result["workspace"]["state"] == "running"
        assert "operation" in result["workspace"]


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [0, 1, 20, 50])
async def test_host_directory_reads_only_authorized_shared_hosts_in_one_batch(count):
    db = Mock()
    query = db.table.return_value
    for method in (query.select, query.in_, query.eq, query.is_):
        method.return_value = query
    ids = [str(i) for i in range(count)]
    query.execute.return_value.data = [{"project_id": p} for p in [*ids, "denied"]]
    grant = SimpleNamespace(allows=lambda action: action == ProjectAction.CONTENT_READ)
    accessible = [(SimpleNamespace(id=p), grant) for p in ids]
    accessible.append((SimpleNamespace(id="denied"), SimpleNamespace(allows=lambda _: False)))
    states = await service_for(db).directory_states(accessible)
    assert list(states) == ids
    db.rpc.assert_not_called()
    if not count:
        db.table.assert_not_called()
        return
    db.table.assert_called_once_with("cloud_workbenches")
    assert query.method_calls == [
        call.select("project_id,state,generation"),
        call.in_("project_id", ids),
        call.eq("is_default", True),
        call.is_("owner_deleted_at", "null"),
        call.is_("agent_registration_id", "null"),
        call.execute(),
    ]
