"""Optional API-lifespan worker. PostgreSQL leases coordinate multiple replicas."""

import asyncio
import logging

from src.infra.execution.runner import run_blocking

from .push_delivery import PushDelivery
from .repository import HostRepository

logger = logging.getLogger(__name__)


async def _deliver(repository, provider, job):
    params = {"p_id": job["id"], "p_lease": job["lease"]}
    try:
        dest = await run_blocking(repository.command, "host_mobile_push_destination", **params)
        result = "discard"
        if dest:
            async with asyncio.timeout(12):
                result = await provider.deliver(dest, job["id"])
    except Exception:
        # Even exception strings can contain full APNs paths or OAuth tokens.
        result = "retry"
    await run_blocking(repository.command, "host_mobile_push_finish", **params, p_result=result)
    logger.info("mobile_push_delivery result=%s", result)


async def dispatch_batch(repository, provider) -> int:
    jobs = await run_blocking(repository.command, "host_mobile_push_claim", p_limit=8)
    async with asyncio.TaskGroup() as tasks:
        for job in jobs or ():
            tasks.create_task(_deliver(repository, provider, job))
    return len(jobs or ())


async def _loop(provider):
    try:
        while True:
            try:
                count = await dispatch_batch(HostRepository(), provider)
                await asyncio.sleep(0.25 if count else 3)
            except Exception:
                logger.warning("mobile_push_batch_unavailable")
                await asyncio.sleep(10)
    finally:
        await provider.close()


async def start_push_worker(settings) -> asyncio.Task | None:
    if not settings.HOST_DEVICES_ENABLED or not settings.MOBILE_PUSH_ENABLED:
        return None
    try:
        provider = await run_blocking(PushDelivery, settings)
    except Exception:
        # Keep Host history usable even if a provider secret is absent or invalid.
        logger.error("mobile_push_configuration_invalid")
        return None
    return asyncio.create_task(_loop(provider), name="host-mobile-push")
