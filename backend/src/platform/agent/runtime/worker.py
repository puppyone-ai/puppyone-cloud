"""Run with python -m src.platform.agent.runtime.worker.

The trusted machine-lifecycle worker process (Step 15e).

Built-in PuppyOne Agent turns now execute inside each cloud computer's PuppyOne
Host over SSH Channel 1, so this process owns only ``SandboxModule``
(``src.platform.workspace.sandbox_worker``): cloud computer lifecycle operations,
external connection reclamation, and project deletion cleanup.

``WORKER_ROLES`` defaults to ``sandbox``. Legacy ``agent,sandbox`` values from
existing deployments are accepted with a deprecation warning and normalized to
``{"sandbox"}``; ``agent``-only or unknown roles are rejected.

On SIGTERM/SIGINT it lets active lifecycle operations finish for
``CLOUD_AGENT_SHUTDOWN_GRACE_SECONDS`` before cancelling. Compute is never
destroyed or paused by shutdown.
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import socket
import subprocess
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from src.infra.execution.process import start_process_concurrency
from src.platform.project.write_lease import install_storage_write_admission
from src.platform.repository_policy import load_repository_policy
from src.platform.sandbox import default_provider
from src.platform.workspace.sandbox_worker import SandboxModule
from src.version_engine.bootstrap.dependencies import build_worker_version_engine_container

logger = logging.getLogger(__name__)

_DEFAULT_OWNER = object()
ROLES = frozenset({"sandbox"})
_ACCEPTED_ROLE_TOKENS = frozenset({"agent", "sandbox"})


@dataclass(frozen=True)
class WorkerIdentity:
    """Process identity for machine-lifecycle worker logs."""

    id: str
    pool: str
    service: str
    environment: str
    host: str
    build: str
    provider: str

    def claim(self) -> dict:
        return {
            "id": self.id,
            "pool": self.pool,
            "service": self.service,
            "environment": self.environment,
            "host": self.host,
            "build": self.build,
            "provider": self.provider,
        }


def _bounded(value: str) -> str:
    return (value or "unknown").strip()[:128] or "unknown"


def _build() -> str:
    for key in ("RAILWAY_GIT_COMMIT_SHA", "PUPPYONE_BUILD_ID"):
        if value := os.environ.get(key, "").strip():
            return value
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=2,
            cwd=Path(__file__).parent,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    return result.stdout.strip() if result.returncode == 0 else "unknown"


def worker_identity(provider: str, *, service: str = "worker:sandbox") -> WorkerIdentity:
    """A new identity per process; a restart is a different worker."""
    from src.config import settings

    return WorkerIdentity(
        id=str(uuid4()),
        pool=settings.AGENT_WORKER_POOL,
        service=_bounded(service),
        environment=_bounded(os.environ.get("RAILWAY_ENVIRONMENT_NAME") or settings.APP_ENV),
        host=_bounded(os.environ.get("RAILWAY_REPLICA_ID") or socket.gethostname()),
        build=_bounded(_build()),
        provider=_bounded(provider),
    )


def worker_roles(value=None) -> frozenset[str]:
    """Parse WORKER_ROLES into ``frozenset({"sandbox"})``.

    Legacy ``agent,sandbox`` is accepted for rollout safety and normalized to
    ``{"sandbox"}``. ``agent``-only, empty, or unknown values are rejected.
    """
    from src.config import settings

    raw = settings.WORKER_ROLES if value is None else value
    parts = raw.split(",") if isinstance(raw, str) else list(raw)
    parsed = frozenset(part.strip() for part in parts if part.strip())
    if not parsed or not parsed <= _ACCEPTED_ROLE_TOKENS or "sandbox" not in parsed:
        raise ValueError(
            f"WORKER_ROLES must include sandbox (Cloud Pi agent role is retired), got {raw!r}"
        )
    if "agent" in parsed:
        logger.warning(
            "cloud_agent_worker_role_deprecated",
            extra={"agent_dispatch": {"configured_roles": sorted(parsed), "active_roles": ["sandbox"]}},
        )
    return ROLES


async def serve(*, workbench_owner=_DEFAULT_OWNER, stop=None, roles=None):
    from src.config import settings

    roles = worker_roles(roles)
    stop = stop or asyncio.Event()
    owns_workbench = workbench_owner is _DEFAULT_OWNER
    engine = build_worker_version_engine_container(probe=True)
    if workbench_owner is _DEFAULT_OWNER:
        from src.platform.access.composition import build_workbench_service

        workbench_owner = build_workbench_service(engine=engine)
    identity = worker_identity(default_provider(), service="worker:" + "+".join(sorted(roles)))
    grace = settings.CLOUD_AGENT_SHUTDOWN_GRACE_SECONDS
    logger.info(
        "cloud_agent_worker_started",
        extra={"agent_dispatch": {**identity.claim(), "roles": sorted(roles)}},
    )
    concurrency = start_process_concurrency()
    sandbox = SandboxModule(
        workbench_owner,
        pool=identity.pool,
        passes=sandbox_passes(workbench_owner, identity.pool),
    )
    module = asyncio.create_task(sandbox.serve(stop=stop, grace=grace))
    try:
        await module
    finally:
        module.cancel()
        await asyncio.gather(module, return_exceptions=True)
        try:
            if owns_workbench:
                await workbench_owner.close()
        finally:
            await concurrency.stop()


def sandbox_passes(workbench_owner, pool):
    """Reclamation owned by the sandbox module (provider operations included)."""
    from src.config import settings
    from src.platform.access.sessions import reclaim_external_connections

    passes = [
        (
            "external_connection_reclamation",
            lambda: reclaim_external_connections(workbench_owner, pool),
        ),
    ]
    if settings.PROJECT_DELETION_CLEANUP_ENABLED:
        # Destroys deleted Projects' machines, so it runs where lifecycle
        # credentials live; an API with connect-only credentials disables it.
        from src.platform.project.deletion_cleanup import process_project_deletion_cleanup

        passes.append(("project_deletion_cleanup", process_project_deletion_cleanup))
    return passes


async def main():
    install_storage_write_admission()
    load_repository_policy()
    stop = asyncio.Event()
    current = asyncio.current_task()
    loop = asyncio.get_running_loop()

    def request_stop():
        if stop.is_set():
            current.cancel()  # A second signal skips the grace period.
        stop.set()

    for value in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(value, request_stop)
    await serve(stop=stop)


if __name__ == "__main__":
    from src.platform.workspace.execution.preflight import main as preflight
    from src.utils.logging_setup import setup_logging

    setup_logging()
    preflight()
    asyncio.run(main())
