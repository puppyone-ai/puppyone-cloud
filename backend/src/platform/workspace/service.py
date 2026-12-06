"""Private workspace access, authorization, audit and live-file use cases."""

import asyncio
import logging
import time
from contextlib import asynccontextmanager, suppress
from uuid import uuid4

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.authorization.factory import build_authorization_service
from src.platform.sandbox import runtime_provider, validate_settings, workspace_stage
from src.platform.workspace.execution.workbench_host import WorkbenchChannel, WorkbenchChannels
from src.platform.workspace.execution.worker_port import WorkerDisconnected, WorkerLost
from src.platform.workspace.filesystem.port import FilesystemError, FilesystemPort, GitTransport
from src.shared_types.grants import ProjectAction
from src.utils.request_context import request_id_var

from .admission import AdmissionSnapshots
from .collaboration import get_agent_collaboration_router
from .desktop_access import check_desktop_entitled
from .errors import WorkspaceError
from .lifecycle import WorkbenchLifecycle, meter_id
from .opening import WorkspaceOpening, same_runtime
from .repository import WorkbenchRepository
from .sync import WorkspaceGit

logger = logging.getLogger(__name__)
MUTATIONS = frozenset({"write", "mkdir", "move", "remove"})


async def _staged(stage, awaitable):
    with workspace_stage(stage):
        return await awaitable


async def _all(*awaitables):
    """Await every check, then raise the first failure: none keeps running unseen."""
    results = await asyncio.gather(*awaitables, return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result
    return results


class _Intent:
    """A mutation's intent audit, written at most once and before the mutation."""

    def __init__(self, record):
        self.record, self.written = record, False

    async def write(self):
        if not self.written:
            await self.record()
            self.written = True


@asynccontextmanager
async def _borrowed(channels, row):
    try:
        async with channels.borrow(row) as host:
            yield host
    except WorkerLost as exc:
        # Compute is gone and the disk is the workspace: maintenance pauses it,
        # and reopening recreates compute on the same disk.
        raise WorkspaceError(503, {"code": "workbench_preparing", "retryable": True}) from exc


def _is_shared_default(row: dict | None) -> bool:
    return bool(row and row.get("is_default") and not row.get("agent_registration_id"))


def _user_override(row: dict, user: str | None) -> dict[str, str]:
    if user and user != row["user_id"]:
        return {"user": user}
    return {}


class WorkbenchAdmission:
    """Synchronous request admission creates identity only, never compute."""

    def __init__(self, repository=None, authorization=None):
        self.repository = repository or WorkbenchRepository()
        self.authorization = authorization or build_authorization_service()
        self.snapshots = AdmissionSnapshots()

    def context(self, user, project, action):
        try:
            context = self.repository.context(user, project)
            grant = self.authorization.authorize_facts(context["facts"], project, user, action)
        except Exception:
            self.snapshots.discard(user, project)
            raise
        self.snapshots.put(user, project, context)
        return context, grant

    def admit(self, context, identity=None):
        if identity is None:
            row = self.repository.default(
                context.user_id, context.project_id, context.policy["revision"]
            )
        else:
            row = self.repository.get(identity)
        if (
            not row
            or row["project_id"] != context.project_id
            or row["owner_deleted_at"] is not None
        ):
            raise WorkspaceError(404, {"code": "workbench_not_found"})
        if not _is_shared_default(row) and row["user_id"] != context.user_id:
            raise WorkspaceError(404, {"code": "workbench_not_found"})
        if not row["is_default"]:
            raise WorkspaceError(409, {"code": "interactive_workspace_required"})
        return row

    def automation(self, context, request):
        return self.repository.command(
            "automation",
            user=context.user_id,
            project=context.project_id,
            request=request,
            revision=context.policy["revision"],
        )


class WorkbenchService(WorkbenchAdmission):
    def __init__(
        self,
        transport: GitTransport,
        filesystem: FilesystemPort,
        billing,
        *,
        repository=None,
        authorization=None,
        channel_factory=WorkbenchChannel,
        providers=runtime_provider,
    ):
        super().__init__(repository, authorization)
        self.transport, self.filesystem, self.billing = transport, filesystem, billing
        self.channel_factory, self.providers = channel_factory, providers
        self.channels = WorkbenchChannels(
            channel_factory,
            idle_seconds=settings.CLOUD_AGENT_FILE_CHANNEL_IDLE_SECONDS,
            limit=settings.CLOUD_AGENT_FILE_CHANNEL_LIMIT,
        )
        self.lifecycle = WorkbenchLifecycle(self)
        self.opening = WorkspaceOpening(self)
        self.git = WorkspaceGit(self)
        # Completion/rejection audits run off the reply path; close() drains them.
        self.audits: set[asyncio.Task] = set()
        self._failed_image_refreshes: dict[tuple[str, str], float] = {}

    async def current(self, user, project):
        context, _ = await run_blocking(
            self.context, user, project, ProjectAction.CONTENT_READ
        )
        return context["workbench"]

    async def request_open(self, user, project, row=None):
        return await self.lifecycle.request(user, project, row)

    async def open(self, user, project):
        return await self.ensure_running({"user_id": user, "project_id": project}, None)

    async def ensure_running(self, run, workbench, *, base=None):
        return await self.lifecycle.ensure_running(run, workbench, base=base)

    async def reap(self):
        await self.lifecycle.reap()

    async def project_collab_mode(self, project) -> str | None:
        getter = getattr(self.repository, "project_collab_mode", None)
        if not callable(getter):
            return None
        return await run_blocking(getter, project)

    async def desktop_entitled(self, user: str, org_id: str | None) -> tuple[bool, str]:
        return await check_desktop_entitled(user_id=user, org_id=org_id)

    async def desktop_entitled_for_project(self, user: str, project: str) -> bool | None:
        try:
            _, grant = await run_blocking(
                self.context, user, project, ProjectAction.CONTENT_READ
            )
            entitled, _ = await self.desktop_entitled(user, getattr(grant, "org_id", None))
            return entitled
        except Exception:
            return None

    async def set_sandbox_settings(self, user, project, value, *, apply_now: bool = False):
        """Merge the owner's choices. ``desktop`` requires a paid plan or paid
        credit top-up; when ``apply_now`` is true, an existing Cloud Computer is
        upgraded in place while preserving its persistent workspace disk.
        ``isolated_agent_sandboxes`` updates the project's collaboration mode
        between ``fly_host_export`` (Tier 2) and ``shared_machine`` (Tier 1)
        and requires project management authority."""
        if not isinstance(value, dict):
            try:
                value = dict(value)
            except Exception as exc:
                raise WorkspaceError(422, {"code": "sandbox_settings_invalid"}) from exc
        else:
            value = dict(value)
        has_isolated = "isolated_agent_sandboxes" in value
        isolated = value.pop("isolated_agent_sandboxes", None)
        if has_isolated and not isinstance(isolated, bool):
            raise WorkspaceError(422, {"code": "sandbox_settings_invalid"})
        try:
            workbench_choices = validate_settings(value)
        except ValueError as exc:
            raise WorkspaceError(422, {"code": "sandbox_settings_invalid"}) from exc
        context, grant = await run_blocking(self.context, user, project, ProjectAction.AGENT_RUN)
        if workbench_choices.get("desktop") is True:
            entitled, reason = await self.desktop_entitled(
                user, getattr(grant, "org_id", None)
            )
            if not entitled:
                raise WorkspaceError(
                    402,
                    {
                        "code": "desktop_plan_required",
                        "reason": reason,
                        "message": "Upgrade your plan or top up credits to enable Cloud Computer Screen",
                    },
                )
        if has_isolated:
            await run_blocking(
                self.authorization.authorize_facts,
                context["facts"],
                project,
                user,
                ProjectAction.PROJECT_MANAGE,
            )
            target_mode = "fly_host_export" if isolated else "shared_machine"
            get_agent_collaboration_router().require_ready(target_mode)
            setter = getattr(self.repository, "set_project_collab_mode", None)
            if not callable(setter):
                raise WorkspaceError(
                    503,
                    {"code": "agent_collaboration_mode_not_ready", "mode": target_mode},
                )
            collab_mode = await run_blocking(setter, project, target_mode)
        else:
            collab_mode = await self.project_collab_mode(project)
        row = context["workbench"] or await run_blocking(
            self.repository.default, user, project, context["revision"]
        )
        if workbench_choices or not has_isolated:
            merged = {**(row.get("sandbox_settings") or {}), **workbench_choices}
            row = await run_blocking(
                self.repository.set_sandbox_settings,
                row,
                merged,
                context["revision"],
                **_user_override(row, user),
            )
        if apply_now:
            row = await self.lifecycle.apply_profile(row, user=user, refresh_artifact=True)
        if isinstance(row, dict) and collab_mode is not None:
            row = {**row, "agent_collab_mode": collab_mode}
        return row

    async def check(self, row, *, user=None):
        actor = user or row["user_id"]
        context, _ = await run_blocking(
            self.context, actor, row["project_id"], ProjectAction.AGENT_RUN
        )
        # Context already contains the interactive default workspace. Automation
        # workspaces have separate identities and still need their exact row.
        current = (
            context["workbench"]
            if _is_shared_default(row)
            else await run_blocking(self.repository.get, row["id"])
        )
        if (
            not current
            or current["id"] != row["id"]
            or current["user_id"] != row["user_id"]
            or current["project_id"] != row["project_id"]
            or current["generation"] != row["generation"]
            or current["state"] != "running"
            or current["owner_deleted_at"] is not None
            or current["binding"] != row["binding"]
            or current.get("compute_epoch") != row.get("compute_epoch")
            or current.get("resource") != row.get("resource")
        ):
            raise WorkerDisconnected("Workspace ownership changed")
        await self.billing.check_session(meter_id(row))

    async def connection(self, row, *, capabilities=(), states=("running",)):
        # Used by already-admitted tasks, including revoked-task cleanup. The
        # task ledger holds occupancy until stop ACK, so idle pause cannot race.
        current = await run_blocking(self.repository.get, row["id"])
        if (
            not current
            or current["generation"] != row["generation"]
            or current["state"] not in states
        ):
            raise WorkerDisconnected("Workbench is not running")
        if capabilities:
            # Optional execution protocols must be checked before reserving a
            # process identity. Old artifacts cannot acknowledge their cleanup.
            async with asyncio.timeout(35), self.channels.borrow(current) as host:
                available = host.service_receipt["runtime"]["capabilities"]
                if not set(capabilities).issubset(available):
                    raise WorkspaceError(409, {"code": "workspace_capability_missing"})
                return host.connection
        host = self.channel_factory(row)
        try:
            return await host.runtime.running_connection(host)
        finally:
            await host.runtime.aclose()

    async def bound(self, user, project, generation, *, write=False):
        action = ProjectAction.CONTENT_WRITE if write else ProjectAction.CONTENT_READ
        context, _ = await run_blocking(self.context, user, project, action)
        row = context["workbench"]
        if row is None:
            raise WorkspaceError(404, {"code": "workbench_not_found"})
        if row["generation"] != generation:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})
        if row["state"] != "running":
            raise WorkspaceError(409, {"code": "workbench_not_running", "state": row["state"]})
        return row, context

    @asynccontextmanager
    async def files(
        self, user, project, generation, *, write=False, watch=False, before_use=None
    ):
        """Admit one file request and lend its channel.

        The SQL revision fence and the runtime billing check pass before the
        channel is used. ``before_use`` (a mutation's intent audit) runs only
        after the canonical policy accepted the caller, concurrently with those
        checks, and always completes before the channel is lent.
        """
        cached = self.snapshots.get(user, project) if not watch else None
        row = (cached or {}).get("workbench")
        if row and row["state"] == "running" and row["generation"] == generation:
            action = ProjectAction.CONTENT_WRITE if write else ProjectAction.CONTENT_READ
            try:
                self.authorization.authorize_facts(cached["facts"], project, user, action)
            except Exception:
                cached = None
            if cached:
                checks = [
                    _staged(
                        "files.admission_activity",
                        run_blocking(
                            self.repository.activity,
                            row,
                            cached["revision"],
                            write=write,
                            **_user_override(row, user),
                        ),
                    ),
                    self.billing.check_session(meter_id(row)),
                ]
                if before_use:
                    checks.append(before_use())
                activity, billing, *rest = await asyncio.gather(*checks, return_exceptions=True)
                for failure in rest:
                    if isinstance(failure, BaseException):
                        raise failure
                if isinstance(activity, BaseException):
                    self.snapshots.discard(user, project)
                    if getattr(activity, "code", None) != "P0001" or (
                        "agent_context_changed" not in str(activity)
                    ):
                        raise activity
                    # Revision changed: load fresh facts, never use the old grant.
                else:
                    if isinstance(billing, BaseException):
                        # The snapshot may predate a new compute epoch; only the
                        # current reservation decides.
                        if meter_id(activity) == meter_id(row):
                            raise billing
                        await self.billing.check_session(meter_id(activity))
                    async with _borrowed(self.channels, activity) as host:
                        yield host
                    return
        with workspace_stage("files.admission"):
            row, context = await self.bound(user, project, generation, write=write)
        checks = [self.billing.check_session(meter_id(row))]
        if not watch:
            checks.append(
                _staged(
                    "files.activity",
                    run_blocking(
                        self.repository.activity,
                        row,
                        context["revision"],
                        write=write,
                        **_user_override(row, user),
                    ),
                )
            )
        if before_use:
            checks.append(before_use())
        results = await _all(*checks)
        if not watch:
            row = results[1]
        async with _borrowed(self.channels, row) as host:
            yield host

    def _audit_later(self, user, project, generation, operation, identity, status):
        task = asyncio.create_task(
            self._record_audit(user, project, generation, operation, identity, status)
        )
        self.audits.add(task)
        task.add_done_callback(self.audits.discard)

    async def _record_audit(self, user, project, generation, operation, identity, status):
        try:
            with workspace_stage("files.audit_" + status):
                await run_blocking(
                    self.repository.audit, user, project, generation, operation, identity, status
                )
        except Exception:
            # The intent row stays as an unknown outcome; the reply is already sent.
            logger.exception(
                "workspace_audit_failed", extra={"operation_id": identity, "status": status}
            )

    async def settle_audits(self):
        """Wait for audit rows already scheduled off the reply path."""
        while self.audits:
            await asyncio.gather(*list(self.audits), return_exceptions=True)

    async def close(self):
        from src.platform.sandbox import close_provider_transports

        try:
            await asyncio.wait_for(self.settle_audits(), timeout=10)
        except TimeoutError:
            logger.warning("workspace_audits_pending_at_close", extra={"count": len(self.audits)})
        await self.opening.observers.close()
        await self.channels.close()
        await close_provider_transports()

    async def file_operation(self, user, project, generation, operation):
        write = operation["action"] in MUTATIONS
        audit_id = str(uuid4())

        def audit(status):
            self._audit_later(user, project, generation, operation, audit_id, status)

        intent = _Intent(
            lambda: _staged(
                "files.audit_intent",
                run_blocking(
                    self.repository.audit, user, project, generation, operation, audit_id, "intent"
                ),
            )
        )
        lent = False
        try:
            # Bounded below the SQL minimum idle interval (60s); a file request
            # cannot outlive the activity admission that protects its connection.
            async with (
                asyncio.timeout(35),
                self.files(
                    user, project, generation, write=write, before_use=intent.write if write else None
                ) as channel,
            ):
                lent = True
                try:
                    with workspace_stage("files.operation"):
                        result = await self.filesystem.operation(channel, operation)
                except FilesystemError as exc:
                    if write:
                        audit("rejected")
                    status = {"file_conflict": 409, "file_not_found": 404}.get(exc.code, 422)
                    raise WorkspaceError(status, {"code": exc.code}) from exc
                if write:
                    # The receipt carries no file bytes, only what the caller sent;
                    # withholding it would turn an admitted, finished write into an
                    # unknown outcome. The next request is admitted afresh.
                    audit("completed")
                    return result
                # Bytes are never handed to a newly-revoked or replaced reader.
                with workspace_stage("files.response_authorization"):
                    current, _ = await self.bound(user, project, generation, write=write)
                    if not same_runtime(channel.admitted_row, current):
                        raise WorkerDisconnected("Workspace changed during file operation")
                return result
        except BaseException:
            # An intent written alongside admission that then refused closes as
            # rejected; after the channel was lent the outcome stays as recorded.
            if intent.written and not lent:
                audit("rejected")
            raise

    async def events(self, user, project, generation):
        async with (
            self.files(user, project, generation, watch=True) as channel,
            self.filesystem.subscribe(channel) as events,
        ):
            await self.bound(user, project, generation)
            yield {"generation": generation, "reset": True}
            while True:
                await self.bound(user, project, generation)
                try:
                    frame = await asyncio.wait_for(events.get(), timeout=10)
                except TimeoutError:
                    yield None
                    continue
                if frame.get("type") != "workspace_changed":
                    raise WorkerDisconnected("Workspace watch disconnected")
                # Permission can change while waiting for a filesystem event.
                await self.bound(user, project, generation)
                # Preserve the public reset contract; path hints are additive.
                yield {"generation": generation, "reset": True, "paths": frame.get("paths")}


    def personal_agent_status(self, user: str, project: str):
        """Zero-allocation status read for the caller's own Personal BYO Agent VM."""
        self.context(user, project, ProjectAction.AGENT_RUN)
        row = self.repository.personal_agent_get(user, project)
        if row is not None and row.get("user_id") != user:
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        return row

    REQUIRED_PERSONAL_AGENT_HOST_VERSION = 2
    _IMAGE_REFRESH_COOLDOWN_SECONDS = 300.0

    async def _maybe_refresh_personal_agent_image(self, user: str, row: dict) -> dict:
        """Best-effort in-place upgrade of a running Personal Agent VM pinned to
        an older sandbox image digest (preserving `/data` / `/home/node`).

        Paused VMs are NEVER replaced synchronously from the public API process;
        instead `request_open` delegates wake + image replacement to the
        lifecycle worker (`agent-worker`), which holds provider mutation rights.
        On running VMs, refresh failures (e.g. read-only API Fly token returning
        `workbench_provider_authentication`, busy tasks, or transient errors)
        fail open with a bounded cooldown so opening a healthy VM is never
        blocked.
        """
        lifecycle = getattr(self, "lifecycle", None)
        artifact = (row.get("binding") or {}).get("artifact")
        workbench_id = str(row.get("id") or "")
        if (
            lifecycle is None
            or not callable(getattr(lifecycle, "apply_profile", None))
            or row.get("state") != "running"
            or not row.get("resource")
            or not artifact
        ):
            return row
        cooldown_key = (workbench_id, str(artifact))
        now = time.monotonic()
        failed_refreshes = getattr(self, "_failed_image_refreshes", None)
        if failed_refreshes is None:
            failed_refreshes = {}
            self._failed_image_refreshes = failed_refreshes
        if failed_refreshes.get(cooldown_key, 0.0) > now:
            return row
        try:
            return await lifecycle.apply_profile(row, user=user, refresh_artifact=True)
        except WorkspaceError as exc:
            detail = getattr(exc, "detail", None)
            code = detail.get("code") if isinstance(detail, dict) else type(exc).__name__
            stage = detail.get("stage") if isinstance(detail, dict) else None
            # Only swallow pre-delete / non-mutating rejections; never hide DB
            # persistence failures after compute was already replaced.
            if code not in {
                "workbench_busy",
                "workbench_provider_authentication",
                "workbench_provider_app_suspended",
                "workbench_provider_upgrade_unsupported",
                "workbench_desktop_image_unavailable",
            }:
                raise
            if code != "workbench_busy":
                if len(failed_refreshes) > 512:
                    failed_refreshes.clear()
                failed_refreshes[cooldown_key] = now + self._IMAGE_REFRESH_COOLDOWN_SECONDS
            logger.warning(
                "personal_agent_image_refresh_skipped",
                extra={
                    "workbench_open": {
                        "stage": stage or "personal_agent_image_refresh",
                        "project_id": row.get("project_id"),
                        "workbench_id": workbench_id,
                        "code": code,
                        "error_type": type(exc).__name__,
                        "request_id": request_id_var.get(),
                    }
                },
            )
            return row

    async def open_personal_agent(self, user: str, project: str):
        """Lazily create and wake the caller's own Personal BYO Agent VM on Tier 2."""
        await run_blocking(self.context, user, project, ProjectAction.AGENT_RUN)
        row = await run_blocking(self.repository.personal_agent, user, project)
        if not row or row.get("user_id") != user or row.get("workbench_kind") != "personal_agent":
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        host_id = row.get("host_workbench_id")
        if host_id:
            host_row = await run_blocking(self.repository.get, host_id)
            if host_row and host_row.get("state") != "running" and not host_row.get("open_requested"):
                await self.request_open(user, project, host_row)
        if row.get("state") == "running" and row.get("resource"):
            row = await self._maybe_refresh_personal_agent_image(user, row)
        if row.get("state") != "running":
            row = await self.request_open(user, project, row)
        return row

    async def _pause_lost_personal_agent(self, row: dict) -> None:
        """Pause a Personal Agent row whose compute vanished so the next open
        cleanly recreates compute on the surviving persistent `/home/node` disk."""
        claim_fn = getattr(self.repository, "lifecycle_claim", None)
        pause_fn = getattr(getattr(self, "lifecycle", None), "pause", None)
        if callable(claim_fn) and callable(pause_fn):
            with suppress(Exception):
                claimed = await run_blocking(claim_fn, row, suspend=True)
                if claimed and claimed.get("acquired"):
                    await pause_fn(claimed["workbench"])

    async def personal_agent_control(
        self,
        user: str,
        project: str,
        action: str,
        payload: dict | None = None,
        *,
        timeout_seconds: float = 120.0,
    ):
        """Invoke one AgentHost control action strictly on the caller's own Personal Agent VM."""
        allowed_actions = {
            "agent-discover",
            "agent-inspect",
            "agent-install",
            "agent-auth-start",
            "agent-auth-callback",
            "agent-run",
            "agent-stop",
        }
        if action not in allowed_actions:
            raise WorkspaceError(422, {"code": "personal_agent_action_invalid", "stage": "admit"})
        context_result = await run_blocking(self.context, user, project, ProjectAction.AGENT_RUN)
        revision = (
            context_result[0].get("revision")
            if isinstance(context_result, tuple)
            and context_result
            and isinstance(context_result[0], dict)
            else None
        )
        row = await run_blocking(self.repository.personal_agent_get, user, project)
        if row is None:
            raise WorkspaceError(409, {"code": "personal_agent_not_provisioned", "stage": "admit"})
        if row.get("user_id") != user or row.get("workbench_kind") != "personal_agent":
            raise WorkspaceError(
                403, {"code": "personal_agent_ownership_mismatch", "stage": "admit"}
            )
        if row.get("state") != "running":
            raise WorkspaceError(
                409,
                {
                    "code": "personal_agent_not_running",
                    "state": row.get("state"),
                    "stage": "admit",
                },
            )

        activity_fn = getattr(self.repository, "activity", None)

        async def _touch_activity():
            if not callable(activity_fn) or revision is None:
                return
            await run_blocking(activity_fn, row, revision, write=False, user=user)

        # Refresh last_activity_at before starting so idle maintenance never pauses
        # the Personal Agent VM while the user is discovering, installing, signing in,
        # or running a BYO CLI turn.
        await _touch_activity()

        async def _keepalive():
            while True:
                await asyncio.sleep(60)
                with suppress(Exception):
                    await _touch_activity()

        async def _connect_channel(target_row: dict, *, stage: str = "connect"):
            started = time.monotonic()
            last_exc: Exception | None = None
            for delay in (0.0, 0.75, 1.5):
                if delay > 0:
                    await asyncio.sleep(delay)
                ch = WorkbenchChannel(target_row, purpose="lifecycle")
                try:
                    await ch.connect()
                    return ch
                except WorkerLost as exc:
                    await ch.close()
                    logger.warning(
                        "personal_agent_machine_lost",
                        extra={
                            "workbench_open": {
                                "project_id": project,
                                "workbench_id": target_row["id"],
                                "action": action,
                                "stage": f"{stage}_worker_lost",
                                "request_id": request_id_var.get(),
                                "elapsed_ms": int((time.monotonic() - started) * 1000),
                                "error": str(exc)[:200],
                            }
                        },
                    )
                    # Pause lost compute so the caller's immediate auto-wake
                    # recreates the machine on the persistent /home/node disk.
                    await self._pause_lost_personal_agent(target_row)
                    raise WorkspaceError(
                        409,
                        {
                            "code": "personal_agent_not_running",
                            "state": "stopped",
                            "stage": f"{stage}_worker_lost",
                            "retryable": True,
                        },
                    ) from exc
                except (WorkerDisconnected, ConnectionError, TimeoutError, OSError) as exc:
                    await ch.close()
                    last_exc = exc
            logger.warning(
                "personal_agent_connect_failed",
                extra={
                    "workbench_open": {
                        "project_id": project,
                        "workbench_id": target_row["id"],
                        "action": action,
                        "stage": stage,
                        "request_id": request_id_var.get(),
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                        "error_type": type(last_exc).__name__ if last_exc else None,
                        "error": str(last_exc)[:300] if last_exc else None,
                    }
                },
            )
            raise WorkspaceError(
                503,
                {
                    "code": "personal_agent_connection_unavailable",
                    "stage": stage,
                    "retryable": True,
                },
            ) from last_exc

        keepalive_task = asyncio.create_task(_keepalive())
        channel = None
        try:
            async with asyncio.timeout(timeout_seconds):
                channel = await _connect_channel(row, stage="connect")
                cap = await channel.control("capabilities")
                needs_upgrade = cap.get("agent_host") != 1 or (
                    action not in {"agent-stop", "agent-auth-callback"}
                    and int(cap.get("agent_host_version") or 1)
                    < self.REQUIRED_PERSONAL_AGENT_HOST_VERSION
                )
                if needs_upgrade:
                    prev_artifact = (row.get("binding") or {}).get("artifact")
                    prev_image = (row.get("resource") or {}).get("image_id")
                    upgraded = await self._maybe_refresh_personal_agent_image(user, row)
                    new_artifact = (upgraded.get("binding") or {}).get("artifact")
                    new_image = (upgraded.get("resource") or {}).get("image_id")
                    if upgraded is not row and (new_artifact != prev_artifact or new_image != prev_image):
                        row = upgraded
                        await channel.close()
                        channel = await _connect_channel(row, stage="connect_post_upgrade")
                        cap = await channel.control("capabilities")
                if cap.get("agent_host") != 1:
                    raise WorkspaceError(
                        503,
                        {
                            "code": "personal_agent_host_unsupported",
                            "stage": "capabilities",
                            "retryable": False,
                        },
                    )
                control_started = time.monotonic()
                try:
                    return await channel.control(action, payload or {}, timeout=timeout_seconds)
                except RuntimeError as exc:
                    logger.warning(
                        "personal_agent_control_failed",
                        extra={
                            "project_id": project,
                            "workbench_id": row["id"],
                            "action": action,
                            "stage": "control",
                            "request_id": request_id_var.get(),
                            "elapsed_ms": int((time.monotonic() - control_started) * 1000),
                            "error": str(exc)[:400],
                        },
                    )
                    raise WorkspaceError(
                        502,
                        {
                            "code": "personal_agent_control_failed",
                            "stage": "control",
                            "action": action,
                            "message": str(exc)[:400],
                        },
                    ) from exc
        finally:
            keepalive_task.cancel()
            await asyncio.gather(keepalive_task, return_exceptions=True)
            if channel is not None:
                await channel.close()
