"""Backend provisioning reconciliation and deduplicated background tasks.

Orchestrates the five reconciliation moments by calling provider primitives
(``run_layers`` and ``install_network``) without ever writing to the database
from background tasks.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from typing import Any

from ..errors import WorkerDisconnected
from ..platforms import platform_family
from .layers import (
    ProvisioningLayer,
    background_layer_ids,
    feature_layer_ids,
    load_layers,
    order,
    required_network_domains,
)

logger = logging.getLogger(__name__)

# Shared deduplicated background install table keyed by computer/sprite ID.
# Reused by Moment 2 (post-create), Moment 4 (agent run), and Screen opening
# so concurrent triggers never run overlapping installations.
BACKGROUND_TASKS: dict[str, asyncio.Task[dict[str, Any]]] = {}


def is_layered_resource(resource: Mapping[str, Any] | None) -> bool:
    """True only for computers provisioned on the new layered path."""
    return isinstance(resource, Mapping) and resource.get("provisioning") == "layers"


def _task_key(row: Mapping[str, Any], explicit: str | None = None) -> str:
    if explicit:
        return explicit
    resource = row.get("resource") if isinstance(row, Mapping) else None
    if isinstance(resource, Mapping) and resource.get("resource_id"):
        return str(resource["resource_id"])
    return str(row.get("id") or "")


def get_background_task(key: str) -> asyncio.Task[dict[str, Any]] | None:
    task = BACKGROUND_TASKS.get(key)
    if task is not None and task.done():
        BACKGROUND_TASKS.pop(key, None)
        return None
    return task


def clear_background_tasks() -> None:
    BACKGROUND_TASKS.clear()


async def write_plan(host: Any, runtime: Any, plan_payload: Mapping[str, Any]) -> None:
    """Atomically write ``/opt/puppyone/layers/plan.json`` via ``run.mjs plan --write``."""
    payload = json.dumps(plan_payload, separators=(",", ":"), sort_keys=True)
    await runtime.run_layers(host, ["plan", "--write"], stdin=payload, timeout=30.0)


async def read(host: Any, runtime: Any) -> dict[str, Any]:
    """Read layer receipts and plan metadata via ``run.mjs status``."""
    raw = await runtime.run_layers(host, ["status"], timeout=30.0)
    return _parse_status(raw)


async def sync(host: Any, runtime: Any, plan_payload: Mapping[str, Any]) -> dict[str, Any]:
    """Write ``plan.json`` and read receipts in one remote exec (``plan --write --status``)."""
    payload = json.dumps(plan_payload, separators=(",", ":"), sort_keys=True)
    raw = await runtime.run_layers(
        host, ["plan", "--write", "--status"], stdin=payload, timeout=30.0
    )
    return _parse_status(raw)


def _parse_status(raw: str | None) -> dict[str, Any]:
    lines = [line.strip() for line in (raw or "").splitlines() if line.strip()]
    if not lines:
        return {"layers": {}, "plan": {}, "plan_written_at": None}
    parsed = json.loads(lines[-1])
    if not isinstance(parsed, dict):
        return {"layers": {}, "plan": {}, "plan_written_at": None}
    return parsed


async def ensure(
    host: Any,
    runtime: Any,
    ids: Sequence[str],
    *,
    plan: Mapping[str, Any] | None = None,
    respect_plan: bool = False,
    check_first: bool = False,
    layers: Mapping[str, ProvisioningLayer] | None = None,
) -> dict[str, Any]:
    """Reconcile ``ids`` (and their transitive ``needs``) on ``host``.

    Flow (architecture §6):
    1. Optionally write ``plan.json`` before running ``ensure``.
    2. When ``check_first=True``, read current receipts first and return immediately
       without flipping network policy if every requested layer is already ready
       at its target version (or intentionally skipped as ``outdated``).
    3. Compute union of ``network`` domains for ``order(ids)``.
    4. Temporarily relax egress via ``runtime.install_network(host, domains)``
       (no-op when egress profile is already ``open``).
    5. Run ``run.mjs ensure [--respect-plan] <ordered ids>``.
    6. Always restore egress in ``install_network`` exit, then read and return
       the updated receipts via ``run.mjs status``.
    """
    registry = layers if layers is not None else load_layers()
    ordered = order(ids, layers=registry)

    current_status: dict[str, Any] | None = None
    if plan is not None and (check_first or not ordered):
        current_status = await sync(host, runtime, plan)
    elif plan is not None:
        await write_plan(host, runtime, plan)

    if not ordered:
        return current_status if current_status is not None else await read(host, runtime)

    if check_first:
        if current_status is None:
            current_status = await read(host, runtime)
        current_layers = current_status.get("layers") or {}
        if all(
            (current_layers.get(layer_id) or {}).get("state") == "outdated"
            or (
                (current_layers.get(layer_id) or {}).get("state") == "ready"
                and isinstance((current_layers.get(layer_id) or {}).get("installed"), int)
                and (current_layers.get(layer_id) or {})["installed"] >= registry[layer_id].version
            )
            for layer_id in ordered
        ):
            return current_status

    domains = required_network_domains(ordered, layers=registry)
    timeout = float(sum(registry[layer_id].timeout_seconds for layer_id in ordered) + 60)
    argv = ["ensure", *(["--respect-plan"] if respect_plan else []), *ordered]

    exec_error: Exception | None = None
    async with runtime.install_network(host, domains):
        try:
            await runtime.run_layers(host, argv, timeout=timeout)
        except WorkerDisconnected as exc:
            exec_error = exc

    status_payload = await read(host, runtime)
    if exec_error is not None:
        layer_states = status_payload.get("layers") or {}
        # If every requested layer is ready or intentionally skipped as outdated, treat as non-fatal.
        still_bad = [
            layer_id
            for layer_id in ordered
            if (layer_states.get(layer_id) or {}).get("state") not in {"ready", "outdated"}
        ]
        if still_bad:
            raise exec_error
    return status_payload


def schedule_background(
    row: Mapping[str, Any],
    channel_factory: Callable[[Any], Any],
    plan_payload: Mapping[str, Any],
    ids: Sequence[str] | None = None,
    *,
    task_key: str | None = None,
    respect_plan: bool = True,
) -> asyncio.Task[dict[str, Any]] | None:
    """Schedule one deduplicated background ``ensure`` task per computer.

    Never writes to the database; cleans itself up from ``BACKGROUND_TASKS`` when done.
    When ``ids`` is omitted, resolves the platform's background desktop layer(s) by
    ``(platform, feature="desktop")`` instead of hardcoding a Linux layer ID.
    """
    key = _task_key(row, task_key)
    if not key:
        return None

    if ids is None:
        family = platform_family(
            row.get("binding") if isinstance(row, Mapping) else None,
            row.get("resource") if isinstance(row, Mapping) else None,
        )
        resolved_ids: tuple[str, ...] = tuple(
            background_layer_ids(plan_payload, platform=family)
        ) or feature_layer_ids(family, "desktop", when="background")
    else:
        resolved_ids = tuple(ids)

    existing = BACKGROUND_TASKS.get(key)
    if existing is not None and not existing.done():
        return existing
    if existing is not None and existing.done():
        BACKGROUND_TASKS.pop(key, None)

    async def _run() -> dict[str, Any]:
        host = channel_factory(row)
        try:
            return await ensure(
                host,
                host.runtime,
                resolved_ids,
                plan=plan_payload,
                respect_plan=respect_plan,
                check_first=True,
            )
        finally:
            with suppress(Exception):
                await host.runtime.aclose()

    task = asyncio.create_task(_run())
    BACKGROUND_TASKS[key] = task

    def _cleanup(done: asyncio.Task[dict[str, Any]]) -> None:
        if BACKGROUND_TASKS.get(key) is done:
            BACKGROUND_TASKS.pop(key, None)
        if not done.cancelled():
            exc = done.exception()
            if exc is not None:
                logger.warning(
                    "provisioning_background_ensure_failed",
                    extra={
                        "workbench_id": row.get("id") if isinstance(row, Mapping) else None,
                        "task_key": key,
                        "ids": list(resolved_ids),
                        "error": str(exc)[:300],
                    },
                )

    task.add_done_callback(_cleanup)
    return task


def schedule_plan_sync(
    row: Mapping[str, Any],
    channel_factory: Callable[[Any], Any],
    plan_payload: Mapping[str, Any],
) -> asyncio.Task[None] | None:
    """Best-effort fire-and-forget ``plan.json`` write (e.g., for non-entitled orgs at Moment 2)."""
    key = _task_key(row)
    if not key:
        return None

    async def _sync() -> None:
        host = channel_factory(row)
        try:
            await write_plan(host, host.runtime, plan_payload)
        except Exception as exc:
            logger.debug(
                "provisioning_plan_sync_skipped",
                extra={"task_key": key, "error": str(exc)[:200]},
            )
        finally:
            with suppress(Exception):
                await host.runtime.aclose()

    return asyncio.create_task(_sync())


async def deliver_host_enrollment(host: Any, runtime: Any, enrollment: Mapping[str, Any]) -> None:
    """Hands a new cloud computer's Host its one-time enrollment code
    (``run.mjs host-enrollment`` as root, the code on stdin, never in argv)."""
    payload = json.dumps(dict(enrollment), separators=(",", ":"), sort_keys=True)
    await runtime.run_layers(host, ["host-enrollment"], stdin=payload, timeout=30.0)


def verify_host_bootstrap(row: Mapping[str, Any], capabilities: Mapping, resource: dict) -> None:
    """New combined images must prove local identity setup before enrollment."""
    from ..control.registry import SINGLE, selected_deployment

    if selected_deployment(row) == SINGLE:
        if (
            type(capabilities.get("combined_host")) is not int
            or capabilities["combined_host"] != 1
            or type(capabilities.get("host_export")) is not int
            or capabilities["host_export"] != 0
        ):
            raise RuntimeError("Single image does not support combined_host v1")
        resource["combined_host"] = 1
    elif "combined_host" in capabilities:
        raise RuntimeError("Unexpected combined image on split deployment")


def image_host_ready(row: Mapping[str, Any]) -> bool:
    """Only an execution machine whose image confirmed its private mount."""
    from ..control.registry import SINGLE, selected_deployment

    resource = row.get("resource") or {}
    if isinstance(resource, Mapping) and "combined_host" in resource:
        return (
            type(resource["combined_host"]) is int
            and resource["combined_host"] == 1
            and selected_deployment(row) == SINGLE
        )
    receipt = resource.get("host_export") if isinstance(resource, Mapping) else None
    return (
        row.get("workbench_kind") == "personal_agent"
        and isinstance(receipt, Mapping)
        and type(receipt.get("host_bootstrap")) is int
        and receipt["host_bootstrap"] == 1
    )


def schedule_host_enrollment(
    row: Mapping[str, Any],
    channel_factory: Callable[[Any], Any],
    enrollment: Mapping[str, Any],
) -> asyncio.Task[None] | None:
    """Best-effort fire-and-forget :func:`deliver_host_enrollment`; a computer
    that misses it gets a fresh code the next time it is ready."""
    key = _task_key(row)
    if not key:
        return None

    async def _deliver() -> None:
        host = None
        image = image_host_ready(row)
        try:
            host = channel_factory(row)
            if image:
                # This authenticated lifecycle channel is bound to the workbench
                # generation. The one-time payload never enters argv or the row.
                async with asyncio.timeout(30):
                    await host.connect()
                    await host.control("host-enrollment", enrollment, timeout=30)
            else:
                await deliver_host_enrollment(host, host.runtime, enrollment)
        except Exception as exc:
            logger.warning(
                "provisioning_host_enrollment_not_delivered",
                extra={"task_key": key, "error": type(exc).__name__},
            )
        finally:
            if host is not None:
                with suppress(Exception):
                    if image:
                        await host.close()
                    else:
                        await host.runtime.aclose()

    return asyncio.create_task(_deliver())
