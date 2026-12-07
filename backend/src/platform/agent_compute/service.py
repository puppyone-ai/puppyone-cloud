"""Thin Control-Plane orchestration for per-user Agent Compute VMs.

AuthN/AuthZ -> wake -> forward to the in-VM agent-compute steward; never reads,
stores, or logs CLI credentials.
"""

from __future__ import annotations

from typing import Any

from .catalog import public_cli_catalog


class AgentComputeService:
    """Thin facade over `WorkbenchService` for per-user Agent Compute actions."""

    def __init__(self, workbench_service: Any) -> None:
        self._workbench = workbench_service

    def status(self, user_id: str, project_id: str):
        return self._workbench.personal_agent_status(user_id, project_id)

    async def open(self, user_id: str, project_id: str):
        return await self._workbench.open_personal_agent(user_id, project_id)

    def catalog(self) -> dict[str, Any]:
        return public_cli_catalog()

    async def discover_agents(self, user_id: str, project_id: str):
        return await self._workbench.personal_agent_control(user_id, project_id, "agent-discover")

    async def inspect_agent(self, user_id: str, project_id: str, agent_id: str):
        return await self._workbench.personal_agent_control(
            user_id, project_id, "agent-inspect", {"agent_id": agent_id}
        )

    async def install_agent(self, user_id: str, project_id: str, agent_id: str):
        return await self._workbench.personal_agent_control(
            user_id,
            project_id,
            "agent-install",
            {"agent_id": agent_id},
            timeout_seconds=360.0,
        )

    async def start_auth(
        self,
        user_id: str,
        project_id: str,
        agent_id: str,
        *,
        method: str | None = None,
    ):
        payload: dict[str, Any] = {"agent_id": agent_id}
        if method:
            payload["method"] = method
        return await self._workbench.personal_agent_control(
            user_id, project_id, "agent-auth-start", payload
        )

    async def poll_auth(
        self, user_id: str, project_id: str, agent_id: str, session_id: str
    ):
        return await self._workbench.personal_agent_control(
            user_id,
            project_id,
            "agent-auth-status",
            {"agent_id": agent_id, "session_id": session_id},
        )

    async def complete_auth(
        self, user_id: str, project_id: str, agent_id: str, payload: dict[str, Any]
    ):
        return await self._workbench.personal_agent_control(
            user_id,
            project_id,
            "agent-auth-callback",
            {"agent_id": agent_id, **payload},
        )

    async def logout_auth(self, user_id: str, project_id: str, agent_id: str):
        return await self._workbench.personal_agent_control(
            user_id,
            project_id,
            "agent-auth-logout",
            {"agent_id": agent_id},
        )

    async def run_turn(self, user_id: str, project_id: str, payload: dict[str, Any]):
        result = await self._workbench.personal_agent_control(
            user_id,
            project_id,
            "agent-run",
            payload,
            timeout_seconds=1800.0,
        )
        return {**result, "sender_user_id": user_id}

    async def stop_run(self, user_id: str, project_id: str, run_id: str):
        return await self._workbench.personal_agent_control(
            user_id, project_id, "agent-stop", {"run_id": run_id}
        )
