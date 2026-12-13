"""Thin Control-Plane facade over a person's own cloud computer: its status,
its wake and the pinned CLI catalog its Host installs. Never reads, stores or
logs CLI credentials (the CLIs sign in on the computer itself).
"""

from __future__ import annotations

from typing import Any

from .catalog import public_cli_catalog


class AgentComputeService:
    """Thin facade over `WorkbenchService` for a person's own cloud computer."""

    def __init__(self, workbench_service: Any) -> None:
        self._workbench = workbench_service

    def status(self, user_id: str, project_id: str):
        return self._workbench.personal_agent_status(user_id, project_id)

    async def open(self, user_id: str, project_id: str):
        return await self._workbench.open_personal_agent(user_id, project_id)

    def catalog(self) -> dict[str, Any]:
        return public_cli_catalog()
