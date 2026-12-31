"""Private workspace access, authorization, audit and live-file use cases."""

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from uuid import NAMESPACE_URL, uuid4, uuid5

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.authorization.factory import build_authorization_service
from src.platform.entitlements.dependencies import get_entitlement_service
from src.platform.sandbox import (
    HOST_EXPORT_COLLABORATION_MODE,
    SINGLE_HOST_COLLAB_ERROR_CODE,
    offered_platforms,
    row_capabilities,
    runtime_provider,
    validate_settings,
    workspace_stage,
)
from src.platform.workspace.execution.workbench_host import WorkbenchChannel, WorkbenchChannels
from src.platform.workspace.execution.worker_port import WorkerDisconnected, WorkerLost
from src.platform.workspace.filesystem.port import FilesystemError, FilesystemPort, GitTransport
from src.shared_types.grants import ProjectAction

from .admission import AdmissionSnapshots, require_execution_owner
from .collaboration import get_agent_collaboration_router
from .desktop_access import check_desktop_entitled
from .errors import WorkspaceError
from .lifecycle import WorkbenchBillingConflict, WorkbenchLifecycle, check_meter, meter_id
from .opening import WorkspaceOpening, same_runtime
from .repository import WorkbenchRepository
from .sync import WorkspaceGit

logger = logging.getLogger(__name__)
MUTATIONS = frozenset(
    {"write", "upload_chunk", "mkdir", "move", "remove", "remove_if_revision", "remove_empty_dir"}
)


def host_enrollment_deployment() -> str | None:
    """The Cloud API base a cloud computer's Host enrolls with and belongs to."""
    base = (settings.PUBLIC_URL or "").strip().rstrip("/")
    return f"{base}/api/v1" if base else None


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


def _is_personal_agent(row: dict | None) -> bool:
    return bool(
        row
        and row.get("workbench_kind") == "personal_agent"
        and not row.get("agent_registration_id")
        and not row.get("is_default")
    )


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
        """Route by the pinned topology. Only split computers need a personal VM."""
        if identity is None:
            default_fn = getattr(self.repository, "default", None)
            policy = getattr(context, "policy", None)
            if callable(default_fn) and isinstance(policy, dict) and "revision" in policy:
                host_row = default_fn(context.user_id, context.project_id, policy["revision"])
                if (
                    isinstance(host_row, dict)
                    and host_row.get("project_id") == context.project_id
                    and host_row.get("owner_deleted_at") is None
                    and row_capabilities(host_row).topology == "single_host"
                ):
                    require_execution_owner(host_row, context.user_id, context.project_id)
                    return host_row
            row = self.repository.personal_agent(context.user_id, context.project_id)
        else:
            row = self.repository.get(identity)
            if (
                not row
                or row["project_id"] != context.project_id
                or row["owner_deleted_at"] is not None
            ):
                raise WorkspaceError(404, {"code": "workbench_not_found"})
            if _is_shared_default(row):
                if row_capabilities(row).topology == "single_host":
                    require_execution_owner(row, context.user_id, context.project_id)
                    return row
                row = self.repository.personal_agent(context.user_id, context.project_id)
            else:
                if row["user_id"] != context.user_id or row.get("agent_registration_id"):
                    raise WorkspaceError(404, {"code": "workbench_not_found"})
                if not _is_personal_agent(row):
                    raise WorkspaceError(409, {"code": "interactive_workspace_required"})
        if (
            not row
            or row["project_id"] != context.project_id
            or row["user_id"] != context.user_id
            or row["owner_deleted_at"] is not None
            or not _is_personal_agent(row)
        ):
            raise WorkspaceError(404, {"code": "workbench_not_found"})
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

    async def directory_states(self, accessible):
        """Only enumerate approved project hosts. Never wake or prepare compute."""
        ids = [
            str(project.id) for project, grant in accessible
            if grant.allows(ProjectAction.CONTENT_READ)
        ]
        if not ids:
            return {}
        rows = await run_blocking(self.repository.directory_states, ids)
        return {row["project_id"]: row for row in rows if row["project_id"] in ids}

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

    async def host_enrollment(self, owner: str | None, machine: str | None) -> dict | None:
        """What a new cloud computer's Host enrolls with (ADR-025 decision A):
        the Cloud's API base and a fresh one-time code, or ``None`` once the
        machine has its Host (or where devices are off)."""
        deployment = host_enrollment_deployment()
        enabled = settings.HOST_DEVICES_ENABLED or (
            settings.SERVICE_ROLE == "agent_worker" and settings.CLOUD_AGENT_HOST_ENROLLMENT_ENABLED
        )
        if not enabled or not deployment or not owner or not machine:
            return None
        from src.platform.hosts.enrollment import HostEnrollments

        code = await run_blocking(HostEnrollments().issue, owner, machine)
        return {"deployment": deployment, "code": code} if code else None

    async def desktop_entitled(self, user: str, org_id: str | None) -> tuple[bool, str]:
        return await check_desktop_entitled(user_id=user, org_id=org_id)

    async def desktop_entitled_for_project(self, user: str, project: str, *, grant=None) -> bool | None:
        try:
            if grant is None or grant.user_id != user or grant.project_id != project:
                _, grant = await run_blocking(
                    self.context, user, project, ProjectAction.CONTENT_READ
                )
            entitled, _ = await self.desktop_entitled(user, getattr(grant, "org_id", None))
            return entitled
        except Exception:
            return None

    async def personal_agent_sandbox_row(self, user: str, project: str):
        """Zero-allocation lookup of the caller's Personal Agent VM (or single-host) for sandbox/screen status."""
        snapshot = self.snapshots.get(user, project)
        host_row = snapshot.get("workbench") if isinstance(snapshot, dict) else None
        if host_row is not None and row_capabilities(host_row).topology == "single_host":
            require_execution_owner(host_row, user, project)
            if host_row.get("state") != "retired" and host_row.get("binding"):
                return host_row
            return {
                "workbench_kind": "personal_agent",
                "state": "retired",
                "binding": None,
                "sandbox_settings": host_row.get("sandbox_settings") or {},
            }
        getter = getattr(self.repository, "personal_agent_get", None)
        row = await run_blocking(getter, user, project) if callable(getter) else None
        if row is not None and row.get("user_id") != user:
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        if row is not None:
            return row
        return {
            "workbench_kind": "personal_agent",
            "state": "retired",
            "binding": None,
            "sandbox_settings": {},
        }

    async def _choose_platform(self, user, project, context, host_row, platform):
        """Record the operating system on the shared computer, before it first starts."""
        row = host_row or await run_blocking(
            self.repository.default, user, project, context["revision"]
        )
        chosen = (row.get("sandbox_settings") or {}).get("platform", "linux")
        if chosen == platform:
            return row
        if row.get("binding") and row.get("state") != "retired":
            raise WorkspaceError(409, {"code": "computer_platform_fixed"})
        return await run_blocking(
            self.repository.set_sandbox_settings,
            row,
            {**(row.get("sandbox_settings") or {}), "platform": platform},
            context["revision"],
            **_user_override(row, user),
        )

    async def set_sandbox_settings(self, user, project, value, *, apply_now: bool = False):
        """Merge the caller's Cloud Computer Screen choices on their own Personal Agent VM.

        ``desktop`` requires a paid seat in this Space; when ``apply_now``
        is true, an unprovisioned Personal Agent VM is opened and an existing one
        is upgraded in place while preserving its persistent ``/home/node`` disk.
        ``isolated_agent_sandboxes`` updates the project's external-Agent
        collaboration mode between Tier 2 host-export and ``shared_machine``
        (Tier 1) and requires project management authority.
        """
        if not isinstance(value, dict):
            try:
                value = dict(value)
            except Exception as exc:
                raise WorkspaceError(422, {"code": "sandbox_settings_invalid"}) from exc
        else:
            value = dict(value)
        platform = value.get("platform")
        if platform is not None and platform not in offered_platforms():
            raise WorkspaceError(422, {"code": "computer_platform_not_offered"})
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
                if reason == "membership_required":
                    raise WorkspaceError(403, {"code": "membership_required"})
                raise WorkspaceError(
                    402,
                    {
                        "code": "desktop_plan_required",
                        "reason": reason,
                        "message": "A paid seat in this Space is required to enable Cloud Computer Screen",
                    },
                )
        host_row = context.get("workbench") if isinstance(context, dict) else None
        if platform is not None:
            host_row = await self._choose_platform(user, project, context, host_row, platform)
            workbench_choices.pop("platform")
        capabilities = row_capabilities(host_row)
        single_host = capabilities.topology == "single_host"
        if single_host and host_row is not None:
            require_execution_owner(host_row, user, project)
        if has_isolated:
            await run_blocking(
                self.authorization.authorize_facts,
                context["facts"],
                project,
                user,
                ProjectAction.PROJECT_MANAGE,
            )
            if isolated and (single_host or capabilities.host_export_transport == "none"):
                raise WorkspaceError(
                    409,
                    {
                        "code": SINGLE_HOST_COLLAB_ERROR_CODE,
                        "message": "Isolated per-Agent sandboxes require a provider with workspace export",
                    },
                )
            target_mode = HOST_EXPORT_COLLABORATION_MODE if isolated else "shared_machine"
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

        if workbench_choices or apply_now:
            if single_host and isinstance(host_row, dict):
                row = host_row
            else:
                row = await run_blocking(self.repository.personal_agent, user, project)
                if not row or row.get("user_id") != user or not _is_personal_agent(row):
                    raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
            if workbench_choices:
                merged = {**(row.get("sandbox_settings") or {}), **workbench_choices}
                row = await run_blocking(
                    self.repository.set_sandbox_settings,
                    row,
                    merged,
                    context["revision"],
                    **_user_override(row, user),
                )
            if apply_now:
                if row.get("state") == "retired" or row.get("resource") is None:
                    row = (
                        await self.request_open(user, project, row)
                        if single_host
                        else await self.open_personal_agent(user, project)
                    )
                else:
                    row = await self.lifecycle.apply_profile(
                        row, user=user, refresh_artifact=True
                    )
        else:
            row = await self.personal_agent_sandbox_row(user, project)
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
        await check_meter(self.billing, row)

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
                    check_meter(self.billing, row),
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
                    # A valid old reservation cannot admit a new compute epoch.
                    if isinstance(billing, BaseException) and not isinstance(
                        billing, WorkbenchBillingConflict
                    ):
                        raise billing
                    if meter_id(activity) != meter_id(row):
                        await check_meter(self.billing, activity)
                    elif isinstance(billing, WorkbenchBillingConflict):
                        raise billing
                    async with _borrowed(self.channels, activity) as host:
                        yield host
                    return
        with workspace_stage("files.admission"):
            row, context = await self.bound(user, project, generation, write=write)
        checks = [check_meter(self.billing, row)]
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
            if meter_id(results[1]) != meter_id(row):
                await check_meter(self.billing, results[1])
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

    def _admit_upload(self, user, project, operation):
        _, grant = self.context(user, project, ProjectAction.CONTENT_WRITE)
        limit = get_entitlement_service().enforced_limit_value(
            grant.org_id, "upload.max_single_file_bytes"
        )
        if limit is not None and operation["total_bytes"] > limit:
            raise WorkspaceError(
                413,
                {
                    "code": "file_too_large",
                    "limit": "upload.max_single_file_bytes",
                    "max_bytes": limit,
                },
            )

    async def file_operation(self, user, project, generation, operation):
        if operation["action"] == "upload_chunk":
            # The client cannot carry a large upload over to a new user,
            # workbench generation or lower entitlement. Each chunk also
            # crosses the normal revision, write, runtime and audit fences.
            await run_blocking(self._admit_upload, user, project, operation)
            key = uuid5(NAMESPACE_URL, f"{user}/{project}/{generation}/{operation['upload_id']}")
            operation = {**operation, "upload_id": str(key)}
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
        """Zero-allocation status read for the caller's Personal Agent VM (or single-host)."""
        ctx, _ = self.context(user, project, ProjectAction.AGENT_RUN)
        host_row = ctx.get("workbench") if isinstance(ctx, dict) else None
        if host_row is not None and row_capabilities(host_row).topology == "single_host":
            require_execution_owner(host_row, user, project)
            return host_row
        row = self.repository.personal_agent_get(user, project)
        if row is not None and row.get("user_id") != user:
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        return row

    REQUIRED_PERSONAL_AGENT_HOST_VERSION = 2

    async def open_personal_agent(self, user: str, project: str):
        """Lazily create and wake the caller's Personal Agent VM (or single-host).

        Never deletes or forcibly upgrades an existing running VM.
        """
        ctx, _ = await run_blocking(self.context, user, project, ProjectAction.AGENT_RUN)
        host_row = ctx.get("workbench") if isinstance(ctx, dict) else None
        if host_row is not None and row_capabilities(host_row).topology == "single_host":
            require_execution_owner(host_row, user, project)
            if host_row.get("state") != "running":
                host_row = await self.request_open(user, project, host_row)
            return host_row
        row = await run_blocking(self.repository.personal_agent, user, project)
        if not row or row.get("user_id") != user or row.get("workbench_kind") != "personal_agent":
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        host_id = row.get("host_workbench_id")
        if host_id:
            host_row = await run_blocking(self.repository.get, host_id)
            if host_row and host_row.get("state") != "running" and not host_row.get("open_requested"):
                await self.request_open(user, project, host_row)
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
