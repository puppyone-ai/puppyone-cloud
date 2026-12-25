"""Read-only rolling deployment check. Run with python -m src.platform.workspace.computer_preflight."""

from __future__ import annotations

import asyncio

from src.platform.billing.gateway import PuppyPayGateway, get_billing_gateway
from src.platform.sandbox import offered_platforms
from src.platform.sandbox.catalog import get_catalog


def compute_profile_id(family: str, cpus: int, memory_mb: int) -> str:
    memory_gib = max(1, -(-int(memory_mb) // 1024))
    return f"{family}-{int(cpus)}c{memory_gib}g"


async def check_computer_meters(gateway: PuppyPayGateway) -> None:
    """Validate all enabled shapes without access to prices or payment identifiers."""
    catalog = get_catalog()
    # Only what this deployment can start: a catalog entry alone sells nothing.
    families = offered_platforms()
    required = {
        compute_profile_id(family, profile.guest.cpus, profile.guest.memory_mb)
        for profile in catalog.profiles.values()
        for family in families
        if family in profile.families
    }
    required.add("standard")
    data = await gateway.request("GET", "/internal/v1/billing/runtime/computer-meters")
    if not all(isinstance(data.get(field), list) for field in ("kinds", "profiles")):
        raise ValueError("Invalid PuppyPay computer meter response")
    missing = {"computer.personal", "computer.project"}.difference(data["kinds"])
    missing.update(required.difference(data["profiles"]))
    if missing:
        raise ValueError("Missing PuppyPay computer meters: " + ", ".join(sorted(missing)))


if __name__ == "__main__":
    asyncio.run(check_computer_meters(get_billing_gateway()))
    print("PuppyPay covers all configured Cloud Computer meters.")
