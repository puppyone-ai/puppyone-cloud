"""Scheduled Agents submit built-in Agent turns to the cloud computer's PuppyOne Host.

APScheduler runs this job as a coroutine on the event loop; blocking database and
authorization reads go through ``run_blocking``, while Host Channel 1 I/O runs
natively on the loop. Automation is not offered, so nothing calls
`load_scheduled_agents` at startup.
"""

import logging
from uuid import uuid4

from apscheduler.job import Job
from fastapi import HTTPException

from src.infra.execution.runner import run_blocking
from src.infra.scheduler.service import get_scheduler_service
from src.platform.agent.host_runner import HostTurnRequest
from src.platform.access.surface_repository import AccessSurfaceRepository
from src.platform.authorization.service import redacted_project_ref
from src.shared_types.grants import ProjectAction
from src.utils.logger import log_error, log_info, log_warning

logger = logging.getLogger(__name__)


def _load_scheduled_surface(
    agent_id: str,
) -> tuple[dict | None, str | None, bool | None, str | None]:
    from src.infra.supabase.client import SupabaseClient
    from src.platform.authorization.factory import build_authorization_service

    client = SupabaseClient().client
    surface = AccessSurfaceRepository(client).get_agent_with_project(agent_id)
    if surface is None:
        return None, None, None, "Agent not found"
    if surface.get("status", "active") != "active":
        return surface, None, None, "agent_paused"
    user_id = surface.get("created_by") or (surface.get("project") or {}).get("created_by")
    if not user_id:
        return surface, None, None, "Agent has no associated user"
    try:
        authorized = build_authorization_service().allows(
            surface["project_id"],
            user_id,
            ProjectAction.AGENT_RUN,
        )
    except Exception:
        logger.warning(
            "scheduled_agent_principal_check_failed",
            extra={"project_ref": redacted_project_ref(surface["project_id"])},
        )
        return surface, user_id, None, "Principal access check failed"
    return surface, user_id, authorized, None


async def execute_agent_task(agent_id: str) -> dict:
    surface, user_id, authorized, error = await run_blocking(_load_scheduled_surface, agent_id)
    if error == "agent_paused":
        return {"status": "skipped", "reason": "agent_paused"}
    if error is not None or surface is None or not user_id:
        return {"status": "failed", "error": error or "Agent not found"}
    if not authorized:
        return {"status": "failed", "error": "principal_invalid"}
    request_id = str(uuid4())
    config = surface.get("config") or {}
    try:
        from src.platform.agent.host_runner import get_host_agent_runner

        runner = get_host_agent_runner()
        turn = HostTurnRequest(
            project_id=surface["project_id"],
            agent_id=agent_id,
            request_id=request_id,
            prompt=config.get("task_content") or "",
        )
        submit_async = getattr(runner, "submit_async", None)
        if callable(submit_async):
            result = await submit_async(user_id, turn, interactive=False)
        else:
            result = await run_blocking(runner.submit, user_id, turn, interactive=False)
        return {"status": "accepted", "run_id": result["id"], "session_id": result["session_id"]}
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        code = detail.get("code") or "agent_submission_failed"
        logger.warning(
            "scheduled_agent_submission_refused",
            extra={"agent_id": agent_id, "code": code, "status_code": exc.status_code},
        )
        return {"status": "failed", "error": str(code)}
    except Exception:
        logger.exception("scheduled_agent_submission_failed", extra={"agent_id": agent_id})
        return {"status": "failed", "error": "Agent submission failed"}


def add_agent_job(agent_id: str, trigger_config: dict, agent_name: str = "") -> Job | None:
    """
    Add a new agent job to the scheduler.

    Args:
        agent_id: The agent's unique ID (used as job_id)
        trigger_config: Configuration containing schedule info
            - schedule: cron expression (e.g., "0 9 * * *")
            - timezone: optional timezone override
            - date: ISO date for one-time execution
            - repeat_type: 'once', 'daily', 'weekly'
        agent_name: Human-readable name for logging
    """
    scheduler = get_scheduler_service()
    if not scheduler.running:
        log_warning(f"Scheduler not running, skipping job for agent {agent_id}")
        return None

    # Remove existing job if any
    remove_agent_job(agent_id)

    # Parse trigger configuration
    trigger = scheduler.parse_trigger(trigger_config)
    if not trigger:
        log_warning(f"Invalid trigger config for agent {agent_id}: {trigger_config}")
        return None

    # Add the job on the asyncio executor so Host Channel 1 I/O runs natively on the loop.
    job = scheduler.add_job(
        execute_agent_task,
        trigger,
        job_id=agent_id,
        name=f"Agent: {agent_name or agent_id}",
        args=[agent_id],
    )

    next_run = job.next_run_time.strftime("%Y-%m-%d %H:%M:%S") if job.next_run_time else "N/A"
    log_info(f"📅 Added job for agent '{agent_name}' ({agent_id}), next run: {next_run}")

    return job


def remove_agent_job(agent_id: str) -> bool:
    """Remove an agent job from the scheduler."""
    removed = get_scheduler_service().remove_job(agent_id)
    if removed:
        log_info(f"🗑️  Removed job for agent {agent_id}")
    return removed


def _scheduled_agent_rows() -> list[dict]:
    return [
        row
        for row in AccessSurfaceRepository().list_all(kind="agent", status="active")
        if (row.get("config") or {}).get("type") == "schedule"
        and ((row.get("config") or {}).get("trigger") or {}).get("type") in {"cron", "scheduled"}
    ]


async def load_scheduled_agents() -> None:
    """Load all schedule agents from database and register jobs."""
    if not get_scheduler_service().scheduler:
        return

    try:
        # Reads the database off the event loop so startup never blocks it.
        agents = await run_blocking(_scheduled_agent_rows)
        log_info(f"📋 Found {len(agents)} schedule agents to load")

        for agent in agents:
            config = agent.get("config") or {}
            trigger = config.get("trigger") or {}
            add_agent_job(
                agent_id=agent["id"],
                trigger_config=trigger.get("config") or trigger,
                agent_name=config.get("name", "Unknown"),
            )

        log_info(f"✅ Loaded {len(agents)} agent jobs")

    except Exception as e:
        log_error(f"❌ Failed to load scheduled agents: {e}")
