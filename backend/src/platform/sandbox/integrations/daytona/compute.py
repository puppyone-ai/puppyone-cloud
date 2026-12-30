"""Private, persistent Linux sandboxes. Never look up resources by display name."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID, uuid5

if TYPE_CHECKING:
    from daytona.v2.daytona import AsyncDaytona
    from daytona.v2.sandbox import AsyncSandbox


@dataclass(frozen=True, slots=True)
class Allocation:
    workbench: UUID
    generation: UUID
    image: str

    def __post_init__(self) -> None:
        if not re.fullmatch(r"img_[A-Za-z0-9_-]+", self.image):
            raise ValueError("Daytona requires a pinned image ID")

    @property
    def key(self) -> str:
        return str(uuid5(self.workbench, str(self.generation)))

    @property
    def labels(self) -> dict[str, str]:
        return {"puppyone_allocation": self.key, "puppyone_image": self.image}

    def check(self, sandbox: AsyncSandbox, expected_id: str | None = None) -> None:
        if (
            not sandbox.id
            or (expected_id is not None and sandbox.id != expected_id)
            or sandbox.persistent is not True
            or sandbox.image is None
            or sandbox.image.id != self.image
            or not self.labels.items() <= (sandbox.labels or {}).items()
        ):
            raise ValueError("Daytona allocation identity mismatch")


class DaytonaCompute:
    def __init__(self, api: AsyncDaytona, *, not_found: type[Exception]):
        self.api = api
        self.not_found = not_found

    @classmethod
    def from_client(cls, client) -> DaytonaCompute:
        from daytona import DaytonaNotFoundError

        return cls(client.v2, not_found=DaytonaNotFoundError)

    async def create(self, allocation: Allocation) -> str:
        sandbox = await self.api.create(
            allocation.image,
            labels=allocation.labels,
            idempotency_key=allocation.key,
            persistent=True,
            spot=False,
            wait_seconds=60,
        )
        allocation.check(sandbox)
        return sandbox.id

    async def _get(self, allocation: Allocation, resource_id: str) -> AsyncSandbox | None:
        if not resource_id or resource_id != resource_id.strip():
            raise ValueError("Missing Daytona resource ID")
        try:
            sandbox = await self.api.get(resource_id)
        except self.not_found:
            return None
        allocation.check(sandbox, resource_id)
        return sandbox

    async def observe(self, allocation: Allocation, resource_id: str) -> str:
        sandbox = await self._get(allocation, resource_id)
        return sandbox.state if sandbox else "absent"

    async def set_running(self, allocation: Allocation, resource_id: str, *, running: bool) -> str:
        sandbox = await self._get(allocation, resource_id)
        if sandbox is None:
            raise LookupError("Daytona disk missing")
        if running and sandbox.state in {"paused", "stopped"}:
            await sandbox.start(timeout=60)
        elif not running and sandbox.state == "started":
            await sandbox.stop(timeout=60)
        else:
            return sandbox.state
        return await self.observe(allocation, resource_id)

    async def delete(self, allocation: Allocation, resource_id: str) -> bool:
        sandbox = await self._get(allocation, resource_id)
        if sandbox is None:
            return True
        if sandbox.state not in {"destroying", "destroyed"}:
            await sandbox.delete(timeout=60)
        # Only an authoritative not-found is absence. Do not recycle a binding
        # on timeout, transient error, permission failure or deletion intent.
        return await self._get(allocation, resource_id) is None
