"""Control-plane lifecycle. A booted kernel is not proof of a usable Server."""

from dataclasses import dataclass
from typing import Protocol

from ...integrations.daytona.compute import Allocation, DaytonaCompute


class Guest(Protocol):
    async def ready(self, allocation: Allocation, resource_id: str) -> bool:
        """Verify the enrolled Server and workspace on this exact generation."""
        ...


@dataclass(frozen=True)
class DaytonaMachine:
    compute: DaytonaCompute
    guest: Guest
    allocation: Allocation
    resource_id: str

    async def open(self) -> str:
        state = await self.compute.set_running(self.allocation, self.resource_id, running=True)
        if state in {"queued", "creating", "starting", "stopping", "pausing", "paused", "stopped"}:
            return "starting"
        if state != "started":
            raise RuntimeError("Daytona machine unavailable")
        if not await self.guest.ready(self.allocation, self.resource_id):
            return "waiting_for_server"
        return "running"

    async def stop(self) -> bool:
        # Stopping preserves the disk only. A paused machine retains memory.
        state = await self.compute.set_running(self.allocation, self.resource_id, running=False)
        return state in {"stopped", "paused"}

    async def destroy(self) -> bool:
        return await self.compute.delete(self.allocation, self.resource_id)
