"""Destroy and verify provider resources known only by provider and id.

Project deletion and legacy Scope Sandbox retirement hold a provider name and a
provider resource id, not a live channel. ``pool`` names the provider account
that owns the resource (see ``port.RESOURCE_POOLS``). Both operations are
idempotent; an unknown provider or pool fails closed.
"""

from __future__ import annotations

from src.shared_types.compute_target import TARGETS

from .identity import target_id as configured_target
from .port import RESOURCE_POOLS
from .registry import runtime_provider


def _checked_pool(pool: str, provider: str, target_id: str | None) -> str:
    if provider == "sprites" or (
        provider in TARGETS
        and TARGETS[provider].bound_image
        and target_id != configured_target(provider)
    ):
        raise ValueError("Resource cleanup requires an explicit provider and matching target")
    if pool not in RESOURCE_POOLS:
        raise ValueError("Unknown sandbox resource pool")
    return pool


async def destroy_resource(
    provider: str, resource_id: str, *, pool: str = "runtime", target_id: str | None = None
) -> None:
    pool = _checked_pool(pool, provider, target_id)
    runtime = runtime_provider(provider)
    try:
        await runtime.destroy_resource(resource_id, pool=pool)
    finally:
        await runtime.aclose()


async def resource_absent(
    provider: str, resource_id: str, *, pool: str = "runtime", target_id: str | None = None
) -> bool:
    pool = _checked_pool(pool, provider, target_id)
    runtime = runtime_provider(provider)
    try:
        return await runtime.resource_absent(resource_id, pool=pool)
    finally:
        await runtime.aclose()
