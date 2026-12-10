"""Public-key delegation to one existing private Hosted Workspace."""

import asyncio
import logging
import time
from contextlib import asynccontextmanager, contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from fastapi import HTTPException

from src.config import settings
from src.exceptions import AppException, PermissionException
from src.infra.execution.runner import run_blocking
from src.platform.access.agent_links import AgentLinkService, agent_connection
from src.platform.access.composition import build_workbench_service
from src.platform.access.credential_repository import SshCredentialRepository
from src.platform.access.credentials import normalize_ssh_public_key
from src.platform.access.grants import GrantService
from src.platform.access.sessions import AccessSessions
from src.platform.workspace.collaboration import (
    get_agent_collaboration_router,
    is_host_export_mode,
    is_host_export_row,
)
from src.platform.workspace.connections import RESUMABLE_STATES, WorkspaceConnections
from src.platform.workspace.errors import WorkspaceError
from src.shared_types.grants import AccessCapability, ProjectAction

from .config import ssh_settings

logger = logging.getLogger(__name__)


def public_key(value):
    try:
        return normalize_ssh_public_key(value)
    except ValueError as exc:
        raise WorkspaceError(422, {"code": "ssh_ed25519_public_key_required"}) from exc


@contextmanager
def access_denials():
    """Authority refusals become one product code the transport can show.

    Revocation, expiry, an owner disconnect, a single-session conflict or a
    lapsed owner entitlement all end delegated access; none is a fault.
    """
    try:
        yield
    except (PermissionError, PermissionException) as exc:
        raise WorkspaceError(403, {"code": "access_denied"}) from exc
    except HTTPException as exc:
        if exc.status_code not in (401, 403):
            raise
        raise WorkspaceError(403, {"code": "access_denied"}) from exc


# Existing callers keep their import while persistence belongs to shared Access.
SshGrantRepository = SshCredentialRepository

# While a Workspace is prepared the connection would otherwise be silent for
# minutes, and proxies and clients drop a connection that says nothing.
PROGRESS_SECONDS = 10


@dataclass(frozen=True)
class SshSession:
    """One SSH connection, admitted once; every command run over it uses this.

    ``id`` is the spent credential: for a linked Agent, also its Access session.
    """

    id: str
    grant: dict
    may_wake: bool

    @property
    def delegated(self):
        return bool(self.grant.get("access_grant_id"))


async def while_telling(work, notify, message, *, seconds, refusal):
    """Await ``work`` and say it is still under way every few seconds.

    At the limit the client hears a product code it can act on, not a fault;
    the durable intent behind ``work`` stays for the next attempt.
    """
    task = asyncio.ensure_future(work)
    started = time.monotonic()
    try:
        async with asyncio.timeout(seconds):
            while not (await asyncio.wait({task}, timeout=PROGRESS_SECONDS))[0]:
                if notify:
                    await notify(message.format(seconds=int(time.monotonic() - started)))
        return task.result()
    except TimeoutError as exc:
        if task.done() and not task.cancelled() and task.exception() is exc:
            raise
        raise WorkspaceError(503, {"code": refusal}) from exc
    finally:
        if not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await task


def ssh_endpoint(config=None):
    import re

    config = config or ssh_settings()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}", config.public_host):
        raise WorkspaceError(503, {"code": "workspace_ssh_not_configured"})
    try:
        key = public_key(config.public_host_key)
    except WorkspaceError as exc:
        raise WorkspaceError(503, {"code": "workspace_ssh_not_configured"}) from exc
    return {
        "host": config.public_host,
        "port": config.public_port,
        "host_public_key": key,
        "known_hosts": (
            f"{config.public_host} {key}"
            if config.public_port == 22
            else f"[{config.public_host}]:{config.public_port} {key}"
        ),
    }


class HostedSshAccess:
    def __init__(
        self,
        workspace,
        grants=None,
        connections=None,
        config=None,
        authority=None,
        sessions=None,
        agent_links=None,
    ):
        self.workspace = workspace
        self.grants = grants or SshGrantRepository()
        self.connections = connections or WorkspaceConnections(workspace)
        self.config = config or ssh_settings()
        self.authority = authority
        self.sessions = sessions
        self.agent_links = agent_links
        self.resume_seconds = 180
        self.first_start_seconds = 420

    def endpoint(self):
        return ssh_endpoint(self.config)

    def linked_agents(self):
        if self.agent_links is None:
            self.agent_links = AgentLinkService(endpoint=self.endpoint)
        return self.agent_links

    def lifecycle(self):
        # Legacy tests/clients do not instantiate new storage until it is needed.
        if self.authority is None:
            self.authority = GrantService()
        if self.sessions is None:
            self.sessions = AccessSessions()
        return self.authority, self.sessions

    async def issue(self, user, project, generation, key, ttl):
        endpoint = self.endpoint()
        key = public_key(key)
        await run_blocking(
            self.workspace.context, user, project, ProjectAction.CREDENTIAL_MANAGE
        )
        row, _ = await self.workspace.bound(user, project, generation, write=True)
        await self.connections.authorize(user, project, row["id"], generation)
        await self.workspace.connection(row, capabilities={"workspace_shell"})
        if not 60 <= ttl <= 3600:
            raise WorkspaceError(422, {"code": "ssh_grant_invalid_expiry"})
        identity = str(uuid4())
        grant = await run_blocking(
            self.grants.create,
            {
                "id": identity,
                "user_id": user,
                "project_id": project,
                "workbench_id": row["id"],
                "generation": generation,
                "public_key": key,
                "expires_at": (datetime.now(UTC) + timedelta(seconds=ttl)).isoformat(),
            },
        )
        return {
            **endpoint,
            "id": identity,
            "username": identity,
            "workbench_id": row["id"],
            "generation": generation,
            "expires_at": grant["expires_at"],
            "command": f"ssh -p {endpoint['port']} {identity}@{endpoint['host']}",
        }

    async def validate(self, identity, *, unused=False, running=True):
        """Check the credential and its delegation; ``running`` also requires live compute."""
        grant, _ = await self._admit(identity, unused=unused, running=running)
        return grant

    async def _admit(self, identity, *, unused=False, running=True):
        """Return the grant and whether it may resume a paused workspace.

        Authentication and session admission run before the workspace may be
        resumed, so they validate authority without requiring a running VM.
        """
        with access_denials():
            return await self._check(identity, unused=unused, running=running)

    async def _check(self, identity, *, unused, running):
        grant = await run_blocking(self.grants.get, str(UUID(identity)))
        if (
            not grant
            or grant.get("revoked_at")
            or (unused and grant.get("used_at"))
            or (
                (unused or not grant.get("access_grant_id"))
                and datetime.fromisoformat(grant["expires_at"].replace("Z", "+00:00"))
                <= datetime.now(UTC)
            )
        ):
            raise PermissionError("SSH grant unavailable")
        # The owner's own credential carries the owner's authority to open it.
        may_wake = True
        if grant.get("access_grant_id"):
            authority, _ = self.lifecycle()
            delegated = await authority.authorize(
                grant["access_grant_id"],
                "ssh",
                session=None if unused else identity,
                project=grant["project_id"],
                workbench=grant["workbench_id"],
            )
            may_wake = AccessCapability.WORKSPACE_WAKE in getattr(delegated, "capabilities", ())
        await self.connections.authorize(
            grant["user_id"],
            grant["project_id"],
            grant["workbench_id"],
            grant["generation"],
            running=running,
        )
        return grant, may_wake

    async def resume(self, grant, may_wake, notify=None):
        """Resume a paused workspace through the sandbox module, then return.

        Only an intent is recorded here; the worker's sandbox module performs
        the provider operation. A replaced workspace (new generation) never
        admits a credential bound to the previous one.
        """
        row = await run_blocking(self.workspace.repository.get, grant["workbench_id"])
        if not row or row.get("owner_deleted_at") or row["generation"] != grant["generation"]:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})
        if row["state"] == "running":
            return
        if row["state"] not in RESUMABLE_STATES or not may_wake:
            raise WorkspaceError(409, {"code": "workbench_not_running", "state": row["state"]})
        if notify:
            await notify("Resuming the workspace; this can take up to a minute.\r\n")
        actor = grant.get("user_id") or row["user_id"]
        row = await while_telling(
            self.workspace.ensure_running(
                {"user_id": actor, "project_id": row["project_id"]}, row
            ),
            notify,
            "Still resuming the workspace ({seconds}s)...\r\n",
            seconds=self.resume_seconds,
            refusal="workspace_preparing",
        )
        if row["generation"] != grant["generation"]:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})

    async def _ensure_fly_host_ready(self, row, notify=None):
        """Ensure the Project default Host VM is running for a Tier 2 Agent VM."""
        if not is_host_export_row(row):
            return None
        host_row = await run_blocking(self.workspace.repository.get, row["host_workbench_id"])
        if not host_row or host_row.get("owner_deleted_at"):
            raise WorkspaceError(409, {"code": "workbench_host_unavailable"})
        if host_row["state"] != "running" or host_row.get("open_requested"):
            if notify:
                await notify("Waking the project workspace; this can take up to a minute.\r\n")
            actor = row.get("actor_user_id") or row["user_id"]
            host_row = await while_telling(
                self.workspace.ensure_running(
                    {"user_id": actor, "project_id": host_row["project_id"]}, host_row
                ),
                notify,
                "Still waking the project workspace ({seconds}s)...\r\n",
                seconds=self.first_start_seconds,
                refusal="workspace_preparing",
            )
        return host_row

    async def start_agent_workspace(self, connection, notify=None):
        """A ticket binds one generation, so a machine must exist before it is minted."""
        row = await self.linked_agents().workspace(connection)
        await self._ensure_fly_host_ready(row, notify)
        if row["state"] == "running" or row["state"] in RESUMABLE_STATES:
            return
        if notify:
            await notify("Preparing your workspace; this can take a few minutes.\r\n")
        actor = row.get("actor_user_id") or row["user_id"]
        await while_telling(
            self.workspace.ensure_running(
                {"user_id": actor, "project_id": row["project_id"]}, row
            ),
            notify,
            "Still preparing your workspace ({seconds}s)...\r\n",
            seconds=self.first_start_seconds,
            refusal="workspace_preparing",
        )

    async def authenticate(self, identity, key):
        try:
            async with asyncio.timeout(10):
                presented = public_key(key.export_public_key())
                connection = agent_connection(identity)
                if connection:
                    return await self.linked_agents().admits(connection, presented) is True
                grant = await self.validate(identity, unused=True, running=False)
                return presented == grant["public_key"]
        except Exception:
            return False

    async def admit(self, identity, notify=None):
        """Admit one SSH connection: its Workspace is ready and its credential spent.

        Every command over the connection then runs under the returned session,
        so signing in, the ticket and the delegation check happen once.
        """
        connection = agent_connection(identity)
        if connection:
            # A linked Agent keeps one key; each connection is one ticket.
            with access_denials():
                await self.start_agent_workspace(connection, notify)
                identity = await self.linked_agents().ticket(connection)
        grant, may_wake = await self._admit(identity, unused=True, running=False)
        await run_blocking(self.grants.consume, identity)
        if connection or grant.get("access_grant_id"):
            router = getattr(self.agent_links, "collaboration", None) or get_agent_collaboration_router()
            wb = None
            repo = getattr(self.workspace, "repository", None)
            if repo is not None and callable(getattr(repo, "get", None)):
                with suppress(Exception):
                    wb = await run_blocking(repo.get, grant["workbench_id"])
            project_mode = wb.get("collaboration_mode") if isinstance(wb, dict) else None
            await router.resolve(project_override=project_mode).before_agent_session(
                self.workspace, grant
            )
        return SshSession(identity, grant, may_wake)

    @asynccontextmanager
    async def open(self, session, notify=None):
        """One command: its own shell, under the connection's session."""
        grant = session.grant
        await self.resume(grant, session.may_wake, notify)
        connection_id = str(uuid4())
        router = getattr(self.agent_links, "collaboration", None) or get_agent_collaboration_router()
        wb = None
        repo = getattr(self.workspace, "repository", None)
        if repo is not None and callable(getattr(repo, "get", None)):
            with suppress(Exception):
                wb = await run_blocking(repo.get, grant["workbench_id"])
        project_mode = wb.get("collaboration_mode") if isinstance(wb, dict) else None
        collab_mode = router.resolve(project_override=project_mode).mode
        if isinstance(wb, dict) and is_host_export_mode(collab_mode) and wb.get("host_workbench_id"):
            host_row = await self._ensure_fly_host_ready(wb, notify)
            mounted = (wb.get("resource") or {}).get("host_export") or {}
            if host_row and (
                mounted.get("host_compute_epoch") != host_row.get("compute_epoch")
                or mounted.get("host_generation") != host_row.get("generation")
            ):
                await self.workspace.lifecycle.ensure_host_export_mounted(wb, host_row=host_row)
        # Tier 1 (shared_machine) external Agents share the project's default
        # Workspace VM whose compute epoch is metered as non-billable "workspace".
        # Meter each delegated command as "external_agent" so Tier 1 accounts for
        # Agent Runtime hours without double-charging Tier 2/0 dedicated Agent VMs
        # (whose compute epochs already bill as "external_agent").
        billing = getattr(self.workspace, "billing", None)
        # Under rolling computer billing the computer's own time is the bill,
        # so a delegated command is not metered a second time.
        meter_command = (
            settings.RUNTIME_COMPUTER_BILLING != "rolling"
            and session.delegated
            and isinstance(wb, dict)
            and not wb.get("agent_registration_id")
            and billing is not None
            and callable(getattr(billing, "start_session", None))
            and callable(getattr(billing, "finish_session", None))
            and callable(getattr(billing, "cancel_session", None))
        )
        activity_run_id = None
        if meter_command:
            try:
                activity_run_id = await billing.start_session(
                    audit_context={
                        "source": "external_agent",
                        "run_id": f"external-agent-cmd:{connection_id}",
                        "project_id": grant["project_id"],
                        "user_id": grant["user_id"],
                        "maximum_runtime_units": settings.RUNTIME_AGENT_MAX_UNITS,
                    }
                )
            except AppException as exc:
                if exc.status_code in (402, 403):
                    raise WorkspaceError(402, {"code": "workbench_plan_required"}) from exc
                raise
        shell_opened = False
        try:
            async with self.connections.open(
                connection_id,
                grant["user_id"],
                grant["project_id"],
                grant["workbench_id"],
                grant["generation"],
                session=session.id if session.delegated else None,
            ) as connection:
                shell_opened = True
                if session.delegated:
                    logger.info(
                        "external_agent_shell_opened",
                        extra={
                            "project_id": grant["project_id"],
                            "workbench_id": grant["workbench_id"],
                            "access_grant_id": grant.get("access_grant_id"),
                            "session_id": session.id,
                            "connection_id": connection_id,
                            "collaboration_mode": collab_mode,
                        },
                    )
                try:
                    yield connection
                finally:
                    if session.delegated:
                        logger.info(
                            "external_agent_shell_closed",
                            extra={
                                "project_id": grant["project_id"],
                                "workbench_id": grant["workbench_id"],
                                "access_grant_id": grant.get("access_grant_id"),
                                "session_id": session.id,
                                "connection_id": connection_id,
                                "collaboration_mode": collab_mode,
                            },
                        )
        finally:
            if activity_run_id:
                try:
                    if shell_opened:
                        await asyncio.shield(
                            billing.finish_session(activity_run_id, retry=True)
                        )
                    else:
                        await asyncio.shield(billing.cancel_session(activity_run_id))
                except Exception:
                    logger.exception(
                        "external_agent_command_settlement_failed",
                        extra={
                            "run_id": activity_run_id,
                            "project_id": grant["project_id"],
                            "connection_id": connection_id,
                        },
                    )

    async def renew_session(self, session):
        """The connection's heartbeat: admission's authority, with no command required.

        A paused Workspace does not end it; the next command resumes the Workspace.
        """
        async with asyncio.timeout(10):
            await self.validate(session.id, running=False)
            if session.delegated:
                _, sessions = self.lifecycle()
                with access_denials():
                    await sessions.renew(session.id)

    async def finish(self, session):
        """The connection ended; its session closes once no command holds the Workspace."""
        if session.delegated:
            _, sessions = self.lifecycle()
            await sessions.finish(session.id)

    async def renew(self, connection, shell):
        """A command's lease. Its authority is the connection's, renewed by ``renew_session``;
        the database fences each renewal against that session as well."""
        async with asyncio.timeout(10):
            with access_denials():
                await self.connections.renew(connection, shell)

    async def revoke(self, user, project, identity):
        await run_blocking(
            self.workspace.context, user, project, ProjectAction.CREDENTIAL_MANAGE
        )
        rows = await run_blocking(self.grants.revoke, identity, user, project)
        if not rows:
            raise WorkspaceError(404, {"code": "ssh_grant_not_found"})


def build_hosted_ssh():
    return HostedSshAccess(build_workbench_service())
