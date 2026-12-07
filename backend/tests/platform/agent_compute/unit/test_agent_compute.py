"""Unit tests for the dedicated `src.platform.agent_compute` domain package."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import src.platform.agent_compute.router as agent_compute_router
from src.platform.agent_compute.catalog import load_cli_catalog, public_cli_catalog
from src.platform.agent_compute.service import AgentComputeService
from src.platform.auth.dependencies import get_current_user


def _build_client(workbench_service: Mock, *, user_id: str = "user-alice") -> TestClient:
    app = FastAPI()
    app.include_router(agent_compute_router.router)
    app.include_router(agent_compute_router.legacy_router)
    app.state.workbench_service = workbench_service
    app.dependency_overrides[agent_compute_router.get_workbench_service] = lambda: workbench_service
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
        user_id=user_id, role="authenticated"
    )
    return TestClient(app)


def test_catalog_reads_single_source_of_truth_with_pinned_versions_and_integrity():
    raw = load_cli_catalog()
    assert raw["schemaVersion"] == 1
    assert set(raw["agents"]) == {"claude", "codex", "opencode", "pi"}
    for agent_id, spec in raw["agents"].items():
        assert spec["id"] == agent_id
        assert spec["package"]
        assert spec["version"]
        assert spec["integrity"].startswith("sha512-")
        assert spec["binary"]

    pub = public_cli_catalog()
    assert pub["schema_version"] == 1
    by_id = {entry["id"]: entry for entry in pub["agents"]}
    assert set(by_id) == {"claude", "codex", "opencode", "pi"}
    for agent_id, entry in by_id.items():
        assert entry["version"] == raw["agents"][agent_id]["version"]
        # Integrity hashes are internal verification details; public catalog stays non-secret.
        assert "integrity" not in entry
        assert "credentialPaths" not in entry


@pytest.mark.asyncio
async def test_service_delegates_strictly_through_workbench_control():
    wb = Mock()
    wb.personal_agent_status.return_value = {"state": "running", "kind": "personal_agent"}
    wb.open_personal_agent = AsyncMock(return_value={"state": "running", "kind": "personal_agent"})
    wb.personal_agent_control = AsyncMock(return_value={"agents": []})

    svc = AgentComputeService(wb)
    assert svc.status("u1", "p1")["state"] == "running"
    assert (await svc.open("u1", "p1"))["state"] == "running"
    await svc.discover_agents("u1", "p1")
    wb.personal_agent_control.assert_awaited_with("u1", "p1", "agent-discover")

    await svc.install_agent("u1", "p1", "codex")
    wb.personal_agent_control.assert_awaited_with(
        "u1", "p1", "agent-install", {"agent_id": "codex"}, timeout_seconds=360.0
    )

    wb.personal_agent_control.return_value = {"run_id": "r1"}
    run_res = await svc.run_turn("u1", "p1", {"agent_id": "codex", "prompt": "hi"})
    assert run_res == {"run_id": "r1", "sender_user_id": "u1"}


def test_canonical_and_legacy_routes_share_identical_behavior():
    wb = Mock()
    wb.personal_agent_status.return_value = {
        "id": "wb-1",
        "generation": 1,
        "project_id": "proj-1",
        "target_ref": "refs/heads/main",
        "workbench_kind": "personal_agent",
        "state": "running",
    }
    wb.personal_agent_control = AsyncMock(
        return_value={
            "agents": [
                {
                    "id": "codex",
                    "installed": True,
                    "installed_version": "0.174.0",
                    "wanted_version": "0.174.0",
                    "needs_update": False,
                    "auth_state": "logged_in",
                }
            ]
        }
    )

    client = _build_client(wb)

    canonical_catalog = client.get("/api/v1/projects/proj-1/agent-compute/catalog")
    assert canonical_catalog.status_code == 200
    assert {a["id"] for a in canonical_catalog.json()["agents"]} == {
        "claude",
        "codex",
        "opencode",
        "pi",
    }

    canonical_status = client.get("/api/v1/projects/proj-1/agent-compute")
    legacy_status = client.get("/api/v1/projects/proj-1/workbench/personal-agent")
    assert canonical_status.status_code == 200
    assert legacy_status.status_code == 200
    assert canonical_status.json() == legacy_status.json()

    canonical_agents = client.get("/api/v1/projects/proj-1/agent-compute/agents")
    legacy_agents = client.get("/api/v1/projects/proj-1/workbench/personal-agent/agents")
    assert canonical_agents.status_code == 200
    assert legacy_agents.status_code == 200
    assert canonical_agents.json() == legacy_agents.json()
