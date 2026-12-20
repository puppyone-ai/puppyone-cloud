from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, TypeVar

from pydantic import BaseModel, ConfigDict, Field

from src.config import settings
from src.exceptions import AppException, ErrorCode
from src.infra.execution.runner import run_blocking
from src.infra.supabase.client import SupabaseClient
from src.platform.billing.gateway import BillingGatewayError, PuppyPayGateway

logger = logging.getLogger(__name__)
T = TypeVar("T")


class RuntimeBillingRun(BaseModel):
    model_config = ConfigDict(extra="ignore")

    run_id: str
    org_id: str
    project_id: str | None = None
    runtime_kind: str
    compute_profile: str = "standard"
    status: str
    idempotency_key: str
    reservation_id: str | None = None
    estimated_units: int = 0
    actual_units: int | None = None
    started_at: datetime | None = None
    heartbeat_at: datetime | None = None
    settled_at: datetime | None = None
    expires_at: datetime | None = None
    attempts: int = 0
    last_error: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime | None = None
    updated_at: datetime | None = None


class RuntimeReservationInactive(ValueError):
    """An admission check found no live reservation for this run."""

    def __init__(self, run: RuntimeBillingRun | None):
        super().__init__("Runtime reservation expired or was exhausted")
        self.run = run


class RuntimeRunRepository:
    TABLE = "runtime_billing_runs"

    def __init__(self, supabase_client: SupabaseClient | None = None):
        self._client = (supabase_client or SupabaseClient()).get_client()

    def get(self, run_id: str) -> RuntimeBillingRun | None:
        response = (
            self._client.table(self.TABLE).select("*").eq("run_id", run_id).limit(1).execute()
        )
        rows = response.data or []
        return RuntimeBillingRun.model_validate(rows[0]) if rows else None

    def create_or_get(self, values: dict[str, Any]) -> tuple[RuntimeBillingRun, bool]:
        existing = self.get(str(values["run_id"]))
        if existing is not None:
            return existing, False
        try:
            response = self._client.table(self.TABLE).insert(values).execute()
        except Exception:
            existing = self.get(str(values["run_id"]))
            if existing is None:
                raise
            return existing, False
        return RuntimeBillingRun.model_validate(response.data[0]), True

    def update(self, run_id: str, values: dict[str, Any]) -> RuntimeBillingRun:
        response = self._client.table(self.TABLE).update(values).eq("run_id", run_id).execute()
        return RuntimeBillingRun.model_validate(response.data[0])

    def update_if_running(self, run_id: str, values: dict[str, Any]) -> RuntimeBillingRun | None:
        """Update a live meter only; a sealed or settling run keeps its frozen facts."""
        response = (
            self._client.table(self.TABLE)
            .update(values)
            .eq("run_id", run_id)
            .in_("status", ["reserved", "running"])
            .execute()
        )
        rows = response.data or []
        return RuntimeBillingRun.model_validate(rows[0]) if rows else None

    def claim_reservation_retry(
        self,
        *,
        run_id: str,
        expected_status: str,
        stale_before: datetime | None = None,
    ) -> RuntimeBillingRun | None:
        query = (
            self._client.table(self.TABLE)
            .update({"status": "pending_reservation", "last_error": None})
            .eq("run_id", run_id)
            .eq("status", expected_status)
            .is_("reservation_id", "null")
        )
        if expected_status == "denied":
            # A competing opener may have changed the reason since our read.
            query = query.eq("last_error", "runtime_credit_insufficient")
        if stale_before is not None:
            query = query.lte("updated_at", stale_before.isoformat())
        response = query.execute()
        rows = response.data or []
        return RuntimeBillingRun.model_validate(rows[0]) if rows else None

    def claim_action(
        self,
        *,
        run_id: str,
        expected_status: str,
        expected_updated_at: datetime | None,
        metadata: dict[str, Any],
    ) -> RuntimeBillingRun | None:
        """Atomically claim one settlement/cancellation attempt.

        `updated_at` is the fencing token when retrying a row that is already
        in `settling`; the database trigger advances it on the winning update.
        """

        query = (
            self._client.table(self.TABLE)
            .update({"status": "settling", "metadata": metadata})
            .eq("run_id", run_id)
            .eq("status", expected_status)
        )
        if expected_updated_at is not None:
            query = query.eq("updated_at", expected_updated_at.isoformat())
        response = query.execute()
        rows = response.data or []
        return RuntimeBillingRun.model_validate(rows[0]) if rows else None

    def recoverable(
        self,
        *,
        retry_before: datetime,
        limit: int = 50,
    ) -> list[RuntimeBillingRun]:
        bounded_limit = max(1, min(limit, 200))
        now_iso = datetime.now(UTC).isoformat()
        retry_response = (
            self._client.table(self.TABLE)
            .select("*")
            .in_("status", ["settling", "failed"])
            .lte("updated_at", retry_before.isoformat())
            .or_(f"metadata->>next_retry_at.is.null,metadata->>next_retry_at.lte.{now_iso}")
            .order("updated_at")
            .limit(bounded_limit)
            .execute()
        )
        rows = list(retry_response.data or [])
        remaining = bounded_limit - len(rows)
        if remaining > 0:
            # A live run is never recovered merely because the worker can see it.
            # Only reservations whose heartbeat lease has actually expired are
            # safe to settle after a process crash.
            expired_response = (
                self._client.table(self.TABLE)
                .select("*")
                .in_("status", ["reserved", "running"])
                .lte("expires_at", now_iso)
                .order("updated_at")
                .limit(remaining)
                .execute()
            )
            rows.extend(expired_response.data or [])
        return [RuntimeBillingRun.model_validate(row) for row in rows]


def _source_kind(source: str) -> str:
    """The PuppyPay runtime kind, which decides whose allowance pays.

    ``agent`` and ``automation`` are an agent working and draw on the
    organization's agent hours; ``workspace`` is a person's hosted workspace
    and is metered for cost only.
    """
    if source in {"agent", "chat_agent", "external_agent"}:
        return "agent"
    if source in {"schedule_agent", "automation"}:
        return "automation"
    if source == "workspace":
        return "workspace"
    if source == "connector":
        return "connector"
    return "sandbox"


def guard_unmetered_hosted_runtime(surface: str) -> None:
    """Prevent paid compute from bypassing reservation/settlement.

    A surface may stay available while metering is disabled or shadowed during
    rollout. Once Hosted switches to required enforcement, every compute path
    must have a durable run identifier and reservation integration; an
    unintegrated path therefore fails closed before provider work starts.
    """

    mode = settings.RUNTIME_METERING_MODE
    if mode == "disabled":
        return
    if mode == "shadow":
        logger.warning("runtime_metering_shadow_unintegrated_surface", extra={"surface": surface})
        return
    raise AppException(
        code=ErrorCode.INTERNAL_SERVER_ERROR,
        status_code=503,
        message="Hosted runtime metering is not available for this operation",
        details={
            "code": "runtime_metering_integration_missing",
            "surface": surface,
        },
    )


class RuntimeMeteringService:
    def __init__(
        self,
        *,
        gateway: PuppyPayGateway | None = None,
        repository: RuntimeRunRepository | None = None,
    ) -> None:
        self._gateway = gateway or PuppyPayGateway()
        self._repository = repository
        self._heartbeat_tasks: dict[str, asyncio.Task[None]] = {}

    @property
    def _repo(self) -> RuntimeRunRepository:
        if self._repository is None:
            self._repository = RuntimeRunRepository()
        return self._repository

    async def execute(
        self,
        *,
        audit_context: dict[str, Any],
        operation: Callable[[], Awaitable[T]],
    ) -> T:
        if settings.RUNTIME_METERING_MODE == "disabled":
            return await operation()
        org_id = str(audit_context.get("org_id") or "")
        project_id = str(audit_context.get("project_id") or "") or None
        if not org_id and project_id:
            from src.platform.project.repository import ProjectRepositorySupabase

            project = await run_blocking(ProjectRepositorySupabase().get_by_id, project_id)
            org_id = str(project.org_id if project is not None else "")
        run_id = str(audit_context.get("run_id") or "")
        if not run_id:
            if settings.RUNTIME_METERING_MODE == "required":
                raise AppException(
                    code=ErrorCode.INTERNAL_SERVER_ERROR,
                    status_code=503,
                    message="Hosted runtime requires a stable billing run identifier",
                    details={"code": "runtime_billing_run_id_missing"},
                )
            run_id = (
                f"{audit_context.get('source', 'sandbox')}:"
                f"{audit_context.get('session_id', 'session')}:{time.time_ns()}"
            )
            logger.warning("runtime_metering_shadow_generated_run_id", extra={"run_id": run_id})
        if not org_id:
            if settings.RUNTIME_METERING_MODE == "required":
                raise AppException(
                    code=ErrorCode.INTERNAL_SERVER_ERROR,
                    status_code=503,
                    message="Hosted runtime is missing organization billing context",
                    details={"code": "runtime_billing_context_missing"},
                )
            logger.warning("runtime_metering_shadow_missing_org", extra={"run_id": run_id})
            return await operation()

        run = await self._reserve(
            run_id=run_id,
            org_id=org_id,
            project_id=project_id,
            actor_id=audit_context.get("user_id"),
            source=_source_kind(str(audit_context.get("source") or "sandbox")),
            maximum_units=int(
                audit_context.get("maximum_runtime_units")
                or settings.RUNTIME_DEFAULT_RESERVATION_UNITS
            ),
        )
        if run is None:
            # Shadow is an observation, never a reservation on the paying ledger.
            started = time.monotonic()
            try:
                maximum_seconds = int(audit_context.get("maximum_runtime_seconds") or 0)
                if maximum_seconds > 0:
                    async with asyncio.timeout(maximum_seconds):
                        return await operation()
                return await operation()
            finally:
                logger.info(
                    "runtime_shadow_observed",
                    extra={"run_id": run_id, "runtime_seconds": int(time.monotonic() - started)},
                )

        started = time.monotonic()
        await run_blocking(
            self._repo.update,
            run_id,
            {"status": "running", "started_at": datetime.now(UTC).isoformat()},
        )
        heartbeat_task = asyncio.create_task(self._heartbeat_loop(run_id, run.reservation_id))
        try:
            maximum_seconds = int(audit_context.get("maximum_runtime_seconds") or 0)
            if maximum_seconds > 0:
                async with asyncio.timeout(maximum_seconds):
                    return await operation()
            return await operation()
        finally:
            heartbeat_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await heartbeat_task
            runtime_seconds = max(0, int(time.monotonic() - started))
            try:
                await asyncio.shield(self._settle(run_id, runtime_seconds))
            except Exception:
                # Do not replace the runtime operation's result with an
                # accounting transport/database failure. The durable running
                # row and PuppyPay reservation lease are recovered later.
                logger.exception("runtime_settlement_unexpected_failure", extra={"run_id": run_id})

    async def ensure_session(self, *, audit_context: dict[str, Any]) -> str | None:
        """Idempotently reserve or reattach one durable workspace compute epoch."""
        if settings.RUNTIME_METERING_MODE == "disabled":
            return None
        identity = str(audit_context["run_id"])
        existing = await run_blocking(self._repo.get, identity)
        if (
            existing is not None
            and existing.status == "unmetered"
            and existing.metadata.get("shadow") is True
            and settings.RUNTIME_METERING_MODE == "shadow"
        ):
            if (existing.org_id, existing.project_id, existing.metadata.get("actor_id")) != (
                audit_context["org_id"],
                audit_context.get("project_id"),
                audit_context.get("user_id"),
            ):
                raise ValueError("Runtime organization binding changed")
            return None
        if existing is not None and existing.status == "running":
            if existing.org_id != audit_context["org_id"]:
                raise ValueError("Runtime organization binding changed")
            return await self.resume_session(
                identity, project_id=audit_context["project_id"], actor_id=audit_context["user_id"]
            )
        return await self.start_session(audit_context=audit_context, retry_credit_denial=True)

    async def start_session(
        self, *, audit_context: dict[str, Any], retry_credit_denial: bool = False
    ) -> str | None:
        """Reserve before creating a provider resource and meter its full lifetime."""

        if settings.RUNTIME_METERING_MODE == "disabled":
            return None
        org_id = str(audit_context.get("org_id") or "")
        project_id = str(audit_context.get("project_id") or "") or None
        if not org_id and project_id:
            from src.platform.project.repository import ProjectRepositorySupabase

            project = await run_blocking(ProjectRepositorySupabase().get_by_id, project_id)
            org_id = str(project.org_id if project is not None else "")
        run_id = str(audit_context.get("run_id") or "")
        if not run_id:
            raise ValueError("session Runtime billing requires a stable run_id")
        if not org_id:
            if settings.RUNTIME_METERING_MODE == "required":
                raise AppException(
                    code=ErrorCode.INTERNAL_SERVER_ERROR,
                    status_code=503,
                    message="Hosted runtime is missing organization billing context",
                    details={"code": "runtime_billing_context_missing"},
                )
            logger.warning("runtime_metering_shadow_missing_org", extra={"run_id": run_id})
            return None

        rolling = bool(audit_context.get("rolling"))
        run = await self._reserve(
            run_id=run_id,
            org_id=org_id,
            project_id=project_id,
            actor_id=audit_context.get("user_id"),
            source=str(audit_context.get("billing_kind") or "")
            or _source_kind(str(audit_context.get("source") or "sandbox")),
            # A rolling meter holds one catalog slice at a time, not a maximum.
            maximum_units=0
            if rolling
            else int(
                audit_context.get("maximum_runtime_units")
                or settings.RUNTIME_DEFAULT_RESERVATION_UNITS
            ),
            compute_profile=str(audit_context.get("compute_profile") or "standard"),
            rolling=rolling,
            retry_credit_denial=retry_credit_denial,
        )
        if run is None:
            return None
        if run.status != "running":
            run = await run_blocking(
                self._repo.update,
                run_id,
                {"status": "running", "started_at": datetime.now(UTC).isoformat()},
            )
        existing = self._heartbeat_tasks.pop(run_id, None)
        if existing is not None:
            existing.cancel()
        self._heartbeat_tasks[run_id] = asyncio.create_task(
            self._heartbeat_loop(run_id, run.reservation_id)
        )
        return run_id

    async def resume_session(self, run_id: str, *, project_id: str, actor_id: str) -> str | None:
        """Reattach an independently fenced execution to its existing meter.

        This does not reserve again or reset started_at. The caller must own
        the Agent run lease; expired/settled reservations fail closed.
        """
        if settings.RUNTIME_METERING_MODE == "disabled":
            return None
        run = await run_blocking(self._repo.get, run_id)
        if run is None or run.status == "unmetered" or not run.reservation_id:
            if settings.RUNTIME_METERING_MODE == "shadow":
                logger.warning(
                    "runtime_session_resume_shadow_bypass",
                    extra={
                        "run_id": run_id,
                        "status": run.status if run is not None else "missing",
                    },
                )
                return None
            raise ValueError("Runtime reservation cannot be resumed")
        if run.project_id != project_id or run.metadata.get("actor_id") != actor_id:
            raise ValueError("Runtime reservation cannot be resumed")
        if run.status != "running":
            if settings.RUNTIME_METERING_MODE == "shadow":
                logger.warning(
                    "runtime_session_resume_shadow_bypass",
                    extra={"run_id": run_id, "status": run.status},
                )
                return None
            raise ValueError("Runtime reservation cannot be resumed")
        try:
            await self._refresh_lease(run)
        except BillingGatewayError as exc:
            if settings.RUNTIME_METERING_MODE == "shadow":
                logger.warning(
                    "runtime_session_resume_shadow_bypass",
                    extra={"run_id": run_id, "reason": _billing_error_code(exc)},
                )
                return None
            raise
        await self._stop_heartbeat(run_id)
        self._heartbeat_tasks[run_id] = asyncio.create_task(
            self._heartbeat_loop(run_id, run.reservation_id)
        )
        return run_id

    async def check_session(self, run_id: str) -> None:
        """Fail closed when a durable runtime reservation is no longer live."""
        if settings.RUNTIME_METERING_MODE == "disabled":
            return
        run = await run_blocking(self._repo.get, run_id)
        if (
            run is None
            or run.status != "running"
            or not run.expires_at
            or run.expires_at <= datetime.now(UTC)
        ):
            if settings.RUNTIME_METERING_MODE == "shadow":
                logger.warning(
                    "runtime_session_check_shadow_bypass",
                    extra={
                        "run_id": run_id,
                        "status": run.status if run is not None else "missing",
                    },
                )
                return
            raise RuntimeReservationInactive(run)

    async def exhausted_past_grace(self, run_id: str) -> bool:
        """Whether a computer has run on empty hours for longer than the grace.

        PuppyPay reports ``exhausted`` at a checkpoint once nothing is held for
        the next slice; the first such checkpoint starts the grace.
        """
        if settings.RUNTIME_METERING_MODE != "required":
            return False
        run = await run_blocking(self._repo.get, run_id)
        if run is None or run.status != "running" or not run.metadata.get("rolling"):
            return False
        if run.metadata.get("billing_state") != "exhausted":
            return False
        raw = run.metadata.get("exhausted_at")
        if not raw:
            return False
        with contextlib.suppress(TypeError, ValueError):
            since = datetime.fromisoformat(str(raw))
            if since.tzinfo is None:
                since = since.replace(tzinfo=UTC)
            elapsed = (datetime.now(UTC) - since).total_seconds()
            return elapsed >= settings.RUNTIME_EXHAUSTED_GRACE_SECONDS
        return False

    async def _refresh_lease(self, run: RuntimeBillingRun) -> dict[str, Any]:
        """Keep a live reservation alive; a rolling meter is charged when due.

        A rolling meter sends its cumulative seconds, so a repeated or late
        checkpoint never charges twice. The answer says whether the next slice
        is held (``ok``), partly held (``low``) or not at all (``exhausted``).
        """
        now = datetime.now(UTC)
        reservation_path = f"/internal/v1/billing/runtime/reservations/{run.reservation_id}"
        if run.metadata.get("rolling"):
            elapsed = _elapsed_runtime_seconds(run, now=now)
            last = int(run.metadata.get("checkpoint_seconds") or 0)
            if elapsed - last >= settings.RUNTIME_CHECKPOINT_SECONDS:
                response = await self._gateway.request(
                    "POST",
                    f"{reservation_path}/checkpoint",
                    body={"runtime_seconds_total": elapsed, "occurred_at": now.isoformat()},
                )
                state = str(response.get("state") or "ok")
                metadata = {
                    **run.metadata,
                    "checkpoint_seconds": int(response.get("runtime_seconds_total") or elapsed),
                    "billing_state": state,
                }
                if state == "exhausted":
                    metadata.setdefault("exhausted_at", now.isoformat())
                    logger.warning(
                        "runtime_computer_hours_exhausted",
                        extra={"run_id": run.run_id, "org_id": run.org_id},
                    )
                else:
                    metadata.pop("exhausted_at", None)
                await run_blocking(
                    self._repo.update_if_running,
                    run.run_id,
                    {
                        "heartbeat_at": now.isoformat(),
                        "expires_at": response["expires_at"],
                        "actual_units": int(response.get("charged_units") or 0),
                        "metadata": metadata,
                    },
                )
                return response
        response = await self._gateway.request(
            "POST",
            f"{reservation_path}/heartbeat",
            body={"extend_seconds": min(3600, settings.RUNTIME_BILLING_HEARTBEAT_SECONDS * 2)},
        )
        await run_blocking(
            self._repo.update_if_running,
            run.run_id,
            {"heartbeat_at": now.isoformat(), "expires_at": response["expires_at"]},
        )
        return response

    async def detach_session(self, run_id: str) -> None:
        """A fenced owner stops its local heartbeat without settling the run."""
        await self._stop_heartbeat(run_id)

    async def seal_session(self, run_id: str) -> RuntimeBillingRun | None:
        """Durably freeze usage in the local billing outbox without contacting PuppyPay.

        Called right after compute stops and before the control-plane state
        transitions to ``paused`` or ``retired``. Because this only writes to
        local PostgreSQL, PuppyPay availability never blocks workspace stop,
        while the exact ``runtime_seconds`` and ``settlement_occurred_at`` are
        preserved for fast-path or background settlement.
        """
        await self._stop_heartbeat(run_id)
        if settings.RUNTIME_METERING_MODE == "disabled":
            return None
        run = await run_blocking(self._repo.get, run_id)
        if (
            run is None
            or not run.reservation_id
            or run.status in {"settled", "canceled", "denied", "expired", "unmetered"}
            or run.metadata.get("cancel_requested")
        ):
            return run
        if run.status in {"settling", "failed"}:
            return run
        if run.status not in {"reserved", "running"}:
            return run
        now = datetime.now(UTC)
        runtime_seconds = _elapsed_runtime_seconds(run, now=now)
        sealed_at = now.isoformat()
        metadata = {
            **run.metadata,
            "runtime_seconds": int(run.metadata.get("runtime_seconds", runtime_seconds)),
            "settlement_occurred_at": str(run.metadata.get("settlement_occurred_at") or sealed_at),
            "sealed_at": str(run.metadata.get("sealed_at") or sealed_at),
        }
        claimed = await run_blocking(
            self._repo.claim_action,
            run_id=run_id,
            expected_status=run.status,
            expected_updated_at=run.updated_at,
            metadata=metadata,
        )
        return claimed or await run_blocking(self._repo.get, run_id)

    async def seal_cancel_session(self, run_id: str) -> RuntimeBillingRun | None:
        """Durably record cancellation intent locally without contacting PuppyPay."""
        await self._stop_heartbeat(run_id)
        if settings.RUNTIME_METERING_MODE == "disabled":
            return None
        run = await run_blocking(self._repo.get, run_id)
        if (
            run is None
            or not run.reservation_id
            or run.status in {"settled", "canceled", "denied", "expired", "unmetered"}
        ):
            return run
        if run.status in {"settling", "failed"}:
            return run
        if run.status not in {"reserved", "running"}:
            return run
        metadata = {
            **run.metadata,
            "cancel_requested": True,
            "sealed_at": datetime.now(UTC).isoformat(),
        }
        claimed = await run_blocking(
            self._repo.claim_action,
            run_id=run_id,
            expected_status=run.status,
            expected_updated_at=run.updated_at,
            metadata=metadata,
        )
        return claimed or await run_blocking(self._repo.get, run_id)

    async def finish_session(self, run_id: str, *, retry: bool = False) -> bool:
        """Settle a successfully started provider resource exactly once."""

        await self._stop_heartbeat(run_id)
        run = await run_blocking(self._repo.get, run_id)
        if run is None or run.status in {"settled", "canceled", "unmetered", "expired"}:
            return True
        runtime_seconds = _elapsed_runtime_seconds(run, now=datetime.now(UTC))
        await self._settle(run_id, runtime_seconds, allow_retry=retry)
        current = await run_blocking(self._repo.get, run_id)
        return current is not None and current.status in {
            "settled",
            "canceled",
            "unmetered",
            "expired",
        }

    async def cancel_session(self, run_id: str, *, retry: bool = False) -> None:
        """Compensate a reservation when the provider never started."""

        await self._stop_heartbeat(run_id)
        await self._cancel(run_id, allow_retry=retry)

    async def _stop_heartbeat(self, run_id: str) -> None:
        task = self._heartbeat_tasks.pop(run_id, None)
        if task is None:
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    async def _reserve(
        self,
        *,
        run_id: str,
        org_id: str,
        project_id: str | None,
        actor_id: str | None,
        source: str,
        maximum_units: int,
        compute_profile: str = "standard",
        rolling: bool = False,
        retry_credit_denial: bool = False,
    ) -> RuntimeBillingRun | None:
        idempotency_key = f"runtime-reserve:{run_id}"
        initial_metadata: dict[str, Any] = {"schema_version": "1.0", "actor_id": actor_id}
        if rolling:
            initial_metadata["rolling"] = True
        shadow = settings.RUNTIME_METERING_MODE == "shadow"
        if shadow:
            initial_metadata["shadow"] = True
        run, created = await run_blocking(
            self._repo.create_or_get,
            {
                "run_id": run_id,
                "org_id": org_id,
                "project_id": project_id,
                "runtime_kind": source,
                "compute_profile": compute_profile,
                "status": "unmetered" if shadow else "pending_reservation",
                **({"started_at": datetime.now(UTC).isoformat()} if shadow else {}),
                "idempotency_key": idempotency_key,
                "estimated_units": maximum_units,
                "metadata": initial_metadata,
            },
        )
        expected_facts = (org_id, project_id, source, maximum_units)
        actual_facts = (
            run.org_id,
            run.project_id,
            run.runtime_kind,
            run.estimated_units,
        )
        if actual_facts != expected_facts:
            raise AppException(
                code=ErrorCode.BAD_REQUEST,
                status_code=409,
                message="Runtime run identifier conflicts with an existing billing run",
                details={"code": "runtime_run_identity_conflict", "run_id": run_id},
            )
        if created and shadow:
            logger.info("runtime_shadow_admitted", extra={"run_id": run_id, "source": source})
            return None
        if not created:
            claim_status: str | None = None
            stale_before: datetime | None = None
            claimed: RuntimeBillingRun | None = None
            if (
                retry_credit_denial
                and run.status == "unmetered"
                and run.metadata.get("shadow") is True
                and run.reservation_id is None
                and run.compute_profile == compute_profile
                and bool(run.metadata.get("rolling")) == rolling
                and run.metadata.get("actor_id") == actor_id
            ):
                # After promotion charge only from the successful new admission.
                claim_status = "unmetered"
            elif run.status == "reservation_failed" and run.reservation_id is None:
                claim_status = "reservation_failed"
            elif (
                retry_credit_denial
                and run.status == "denied"
                and run.last_error == "runtime_credit_insufficient"
                and run.reservation_id is None
                and run.compute_profile == compute_profile
                and bool(run.metadata.get("rolling")) == rolling
                and run.metadata.get("actor_id") == actor_id
                and run.idempotency_key == idempotency_key
            ):
                # A fresh workspace open can recheck the balance after a top-up.
                # Reclaim the same unreserved epoch and use the same gateway key.
                claim_status = "denied"
            elif run.status == "pending_reservation" and run.reservation_id is None:
                stale_before = datetime.now(UTC) - timedelta(
                    seconds=settings.RUNTIME_RESERVATION_CLAIM_SECONDS
                )
                updated_at = run.updated_at
                if updated_at is not None:
                    if updated_at.tzinfo is None:
                        updated_at = updated_at.replace(tzinfo=UTC)
                    if updated_at <= stale_before:
                        claim_status = "pending_reservation"
            # A shadow request must never reclaim an existing reservation for billing.
            if claim_status is not None and not shadow:
                claimed = await run_blocking(
                    self._repo.claim_reservation_retry,
                    run_id=run_id,
                    expected_status=claim_status,
                    stale_before=stale_before,
                )
                if claimed is not None:
                    run = claimed
                else:
                    run = await run_blocking(self._repo.get, run_id) or run
            if claim_status is None or claimed is None:
                code = (
                    "runtime_run_already_terminal"
                    if run.status in {"settled", "canceled", "denied", "expired", "unmetered"}
                    else "runtime_run_in_progress"
                )
                raise AppException(
                    code=ErrorCode.BAD_REQUEST,
                    status_code=409,
                    message="Runtime run identifier is already in use",
                    details={"code": code, "run_id": run_id, "status": run.status},
                )
        try:
            response = await self._gateway.request(
                "POST",
                "/internal/v1/billing/runtime/reservations",
                idempotency_key=idempotency_key,
                body={
                    "org_id": org_id,
                    "project_id": project_id,
                    "actor_id": actor_id,
                    "run_id": run_id,
                    "source": source,
                    "compute_profile": compute_profile,
                    **({"rolling": True} if rolling else {"maximum_units": maximum_units}),
                },
            )
        except BillingGatewayError as exc:
            failure_status = "denied" if exc.status_code < 500 else "reservation_failed"
            await run_blocking(
                self._repo.update,
                run_id,
                {
                    "status": failure_status,
                    "attempts": run.attempts + 1,
                    "last_error": _billing_error_code(exc),
                },
            )
            raise _runtime_error(exc) from exc
        reserved: dict[str, Any] = {
            "status": "reserved",
            "reservation_id": response["reservation_id"],
            "expires_at": response["expires_at"],
            "heartbeat_at": datetime.now(UTC).isoformat(),
            "last_error": None,
        }
        if run.metadata.get("shadow"):
            reserved["metadata"] = initial_metadata
        if rolling:
            reserved["metadata"] = {
                **reserved.get("metadata", run.metadata),
                "rolling": True,
                "billing_state": str(response.get("state") or "ok"),
            }
        return await run_blocking(self._repo.update, run_id, reserved)

    async def _heartbeat_loop(self, run_id: str, reservation_id: str | None) -> None:
        if not reservation_id:
            return
        while True:
            await asyncio.sleep(settings.RUNTIME_BILLING_HEARTBEAT_SECONDS)
            try:
                run = await run_blocking(self._repo.get, run_id)
                if run is None or run.status not in {"reserved", "running"}:
                    return
                await self._refresh_lease(run)
            except Exception as exc:  # heartbeat failure is repaired/settled by the durable run
                logger.warning(
                    "runtime_heartbeat_failed",
                    extra={"run_id": run_id, "error_type": type(exc).__name__},
                )

    async def _settle(
        self,
        run_id: str,
        runtime_seconds: int,
        *,
        allow_retry: bool = False,
    ) -> bool:
        run = await run_blocking(self._repo.get, run_id)
        if (
            run is None
            or not run.reservation_id
            or run.status in {"settled", "canceled", "denied", "expired", "unmetered"}
            or run.metadata.get("cancel_requested")
        ):
            return False
        if run.status not in {"reserved", "running", "settling", "failed"}:
            return False
        if run.status in {"settling", "failed"} and not allow_retry:
            return False
        if run.status in {"settling", "failed"} and run.updated_at is None:
            logger.error("runtime_settlement_missing_fencing_timestamp", extra={"run_id": run_id})
            return False
        stable_runtime_seconds = int(run.metadata.get("runtime_seconds", runtime_seconds))
        occurred_at = str(
            run.metadata.get("settlement_occurred_at") or datetime.now(UTC).isoformat()
        )
        idempotency_key = str(
            run.metadata.get("settlement_idempotency_key") or f"runtime-settle:{run_id}"
        )
        metadata = {
            **run.metadata,
            "runtime_seconds": stable_runtime_seconds,
            "settlement_occurred_at": occurred_at,
        }
        claimed = await run_blocking(
            self._repo.claim_action,
            run_id=run_id,
            expected_status=run.status,
            expected_updated_at=run.updated_at,
            metadata=metadata,
        )
        if claimed is None:
            return False
        run = claimed
        try:
            response = await self._gateway.request(
                "POST",
                f"/internal/v1/billing/runtime/reservations/{run.reservation_id}/settle",
                idempotency_key=idempotency_key,
                body={
                    "runtime_seconds": stable_runtime_seconds,
                    "occurred_at": occurred_at,
                },
            )
        except BillingGatewayError as exc:
            error_code = _billing_error_code(exc)
            if (
                exc.status_code == 409
                and error_code == "runtime_exceeds_reservation"
                and not metadata.get("settlement_capped")
            ):
                capped_seconds, reserved_units = _capped_settlement_seconds(
                    run, stable_runtime_seconds, exc
                )
                if capped_seconds is not None:
                    capped_key = f"runtime-settle:{run_id}:capped"
                    metadata = {
                        **metadata,
                        "uncapped_runtime_seconds": stable_runtime_seconds,
                        "runtime_seconds": capped_seconds,
                        "settlement_capped": True,
                        "settlement_idempotency_key": capped_key,
                    }
                    logger.error(
                        "runtime_settlement_capped_to_reservation",
                        extra={
                            "run_id": run_id,
                            "uncapped_runtime_seconds": stable_runtime_seconds,
                            "capped_runtime_seconds": capped_seconds,
                            "reserved_units": reserved_units,
                        },
                    )
                    try:
                        response = await self._gateway.request(
                            "POST",
                            f"/internal/v1/billing/runtime/reservations/{run.reservation_id}/settle",
                            idempotency_key=capped_key,
                            body={
                                "runtime_seconds": capped_seconds,
                                "occurred_at": occurred_at,
                            },
                        )
                    except BillingGatewayError as retry_exc:
                        exc = retry_exc
                        error_code = _billing_error_code(retry_exc)
                    else:
                        settled_metadata = {
                            k: v for k, v in metadata.items() if k != "next_retry_at"
                        }
                        await run_blocking(
                            self._repo.update,
                            run_id,
                            {
                                "status": "settled",
                                "actual_units": int(response["runtime_units"]),
                                "settled_at": datetime.now(UTC).isoformat(),
                                "last_error": None,
                                "metadata": settled_metadata,
                            },
                        )
                        return True
            if (
                exc.status_code == 409
                and error_code == "runtime_settlement_behind_checkpoint"
                and not metadata.get("settlement_raised_to_checkpoint")
            ):
                # A checkpoint raced the seal and reported more time than the
                # sealed stop. The checkpoint is already charged; settle there.
                try:
                    checkpointed = int(_billing_error_details(exc).get("checkpointed_seconds") or 0)
                except (TypeError, ValueError):
                    checkpointed = 0
                if checkpointed > stable_runtime_seconds:
                    raised_key = f"runtime-settle:{run_id}:checkpoint"
                    metadata = {
                        **metadata,
                        "runtime_seconds": checkpointed,
                        "settlement_raised_to_checkpoint": True,
                        "settlement_idempotency_key": raised_key,
                    }
                    try:
                        response = await self._gateway.request(
                            "POST",
                            f"/internal/v1/billing/runtime/reservations/{run.reservation_id}/settle",
                            idempotency_key=raised_key,
                            body={"runtime_seconds": checkpointed, "occurred_at": occurred_at},
                        )
                    except BillingGatewayError as retry_exc:
                        exc = retry_exc
                        error_code = _billing_error_code(retry_exc)
                    else:
                        await run_blocking(
                            self._repo.update,
                            run_id,
                            {
                                "status": "settled",
                                "actual_units": int(response["runtime_units"]),
                                "settled_at": datetime.now(UTC).isoformat(),
                                "last_error": None,
                                "metadata": {
                                    k: v for k, v in metadata.items() if k != "next_retry_at"
                                },
                            },
                        )
                        return True
            if exc.status_code in {404, 409} and error_code in _TERMINAL_SETTLEMENT_ERRORS:
                details = _billing_error_details(exc)
                terminal_status = (
                    "canceled"
                    if error_code == "reservation_not_active"
                    and details.get("status") == "canceled"
                    else "expired"
                )
                terminal_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
                await run_blocking(
                    self._repo.update,
                    run_id,
                    {
                        "status": terminal_status,
                        "attempts": run.attempts + 1,
                        "last_error": error_code,
                        "metadata": terminal_metadata,
                    },
                )
                logger.error(
                    "runtime_settlement_abandoned_terminal",
                    extra={
                        "run_id": run_id,
                        "reason": error_code,
                        "terminal_status": terminal_status,
                    },
                )
                return True
            new_attempts = run.attempts + 1
            retry_at = _next_retry_at(new_attempts, now=datetime.now(UTC))
            retry_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
            if retry_at is not None:
                retry_metadata["next_retry_at"] = retry_at
            await run_blocking(
                self._repo.update,
                run_id,
                {
                    "status": "failed",
                    "attempts": new_attempts,
                    "last_error": error_code,
                    "metadata": retry_metadata,
                },
            )
            logger.error(
                "runtime_settlement_deferred",
                extra={
                    "run_id": run_id,
                    "reason": error_code,
                    "attempts": new_attempts,
                    "next_retry_at": retry_at,
                },
            )
            if new_attempts >= RUNTIME_BILLING_DEAD_LETTER_ATTEMPTS:
                logger.error(
                    "runtime_settlement_dead_letter_alert",
                    extra={
                        "run_id": run_id,
                        "reason": error_code,
                        "attempts": new_attempts,
                    },
                )
            return True
        settled_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
        await run_blocking(
            self._repo.update,
            run_id,
            {
                "status": "settled",
                "actual_units": int(response["runtime_units"]),
                "settled_at": datetime.now(UTC).isoformat(),
                "last_error": None,
                "metadata": settled_metadata,
            },
        )
        return True

    async def _cancel(self, run_id: str, *, allow_retry: bool = False) -> bool:
        run = await run_blocking(self._repo.get, run_id)
        if (
            run is None
            or not run.reservation_id
            or run.status in {"settled", "canceled", "denied", "expired", "unmetered"}
        ):
            return False
        cancel_requested = bool(run.metadata.get("cancel_requested"))
        if run.status in {"settling", "failed"}:
            if not allow_retry or not cancel_requested:
                return False
            if run.updated_at is None:
                logger.error(
                    "runtime_cancellation_missing_fencing_timestamp",
                    extra={"run_id": run_id},
                )
                return False
        elif run.status not in {"reserved", "running"}:
            return False
        metadata = {**run.metadata, "cancel_requested": True}
        claimed = await run_blocking(
            self._repo.claim_action,
            run_id=run_id,
            expected_status=run.status,
            expected_updated_at=run.updated_at,
            metadata=metadata,
        )
        if claimed is None:
            return False
        run = claimed
        try:
            await self._gateway.request(
                "POST",
                f"/internal/v1/billing/runtime/reservations/{run.reservation_id}/cancel",
                idempotency_key=f"runtime-cancel:{run_id}",
            )
        except BillingGatewayError as exc:
            error_code = _billing_error_code(exc)
            if exc.status_code in {404, 409} and error_code in _TERMINAL_CANCELLATION_ERRORS:
                details = _billing_error_details(exc)
                terminal_status = (
                    "canceled"
                    if error_code == "reservation_not_active"
                    and details.get("status") == "canceled"
                    else "expired"
                )
                terminal_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
                await run_blocking(
                    self._repo.update,
                    run_id,
                    {
                        "status": terminal_status,
                        "attempts": run.attempts + 1,
                        "last_error": error_code,
                        "metadata": terminal_metadata,
                    },
                )
                logger.error(
                    "runtime_cancellation_abandoned_terminal",
                    extra={
                        "run_id": run_id,
                        "reason": error_code,
                        "terminal_status": terminal_status,
                    },
                )
                return True
            new_attempts = run.attempts + 1
            retry_at = _next_retry_at(new_attempts, now=datetime.now(UTC))
            retry_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
            if retry_at is not None:
                retry_metadata["next_retry_at"] = retry_at
            await run_blocking(
                self._repo.update,
                run_id,
                {
                    "status": "failed",
                    "attempts": new_attempts,
                    "last_error": error_code,
                    "metadata": retry_metadata,
                },
            )
            logger.error(
                "runtime_cancellation_deferred",
                extra={
                    "run_id": run_id,
                    "reason": error_code,
                    "attempts": new_attempts,
                    "next_retry_at": retry_at,
                },
            )
            if new_attempts >= RUNTIME_BILLING_DEAD_LETTER_ATTEMPTS:
                logger.error(
                    "runtime_cancellation_dead_letter_alert",
                    extra={
                        "run_id": run_id,
                        "reason": error_code,
                        "attempts": new_attempts,
                    },
                )
            return True
        canceled_metadata = {k: v for k, v in metadata.items() if k != "next_retry_at"}
        await run_blocking(
            self._repo.update,
            run_id,
            {
                "status": "canceled",
                "actual_units": 0,
                "settled_at": datetime.now(UTC).isoformat(),
                "last_error": None,
                "metadata": canceled_metadata,
            },
        )
        return True

    async def recover_once(self) -> int:
        recovered = 0
        now = datetime.now(UTC)
        retry_before = now - timedelta(seconds=settings.RUNTIME_BILLING_RECOVERY_RETRY_SECONDS)
        runs = await run_blocking(
            self._repo.recoverable,
            retry_before=retry_before,
            limit=50,
        )
        for run in runs:
            try:
                if not run.reservation_id:
                    continue
                if not _retry_due(run, now=now):
                    continue
                if run.metadata.get("cancel_requested"):
                    if await self._cancel(run.run_id, allow_retry=True):
                        recovered += 1
                    continue
                runtime_seconds = int(run.metadata.get("runtime_seconds") or 0)
                if runtime_seconds <= 0 and run.started_at:
                    runtime_seconds = _elapsed_runtime_seconds(run, now=now)
                if await self._settle(run.run_id, runtime_seconds, allow_retry=True):
                    recovered += 1
            except Exception:
                # One malformed or temporarily unavailable reservation must
                # not starve the remainder of the recovery batch.
                logger.exception("runtime_recovery_item_failed", extra={"run_id": run.run_id})
        return recovered


RUNTIME_BILLING_MAX_BACKOFF_SECONDS = 3600
RUNTIME_BILLING_DEAD_LETTER_ATTEMPTS = 5

_TERMINAL_SETTLEMENT_ERRORS = frozenset(
    {
        "reservation_settlement_window_expired",
        "reservation_not_found",
        "reservation_not_active",
    }
)
_TERMINAL_CANCELLATION_ERRORS = frozenset(
    {
        "reservation_not_found",
        "reservation_not_active",
        "reservation_already_settled",
    }
)


def _elapsed_runtime_seconds(run: RuntimeBillingRun, *, now: datetime) -> int:
    if not run.started_at:
        return 0
    started = run.started_at
    if started.tzinfo is None:
        started = started.replace(tzinfo=UTC)
    return max(0, int((now - started).total_seconds()))


def _recovery_backoff_seconds(attempts: int) -> int:
    base = settings.RUNTIME_BILLING_RECOVERY_RETRY_SECONDS
    if attempts <= 1:
        return base
    return min(RUNTIME_BILLING_MAX_BACKOFF_SECONDS, base * (2 ** min(attempts - 1, 6)))


def _next_retry_at(attempts: int, *, now: datetime) -> str | None:
    """Extra exponential backoff starting on the 2nd consecutive failure.

    The 1st failure already waits ``RUNTIME_BILLING_RECOVERY_RETRY_SECONDS`` via
    ``RuntimeRunRepository.recoverable(retry_before=...)``.
    """
    if attempts <= 1:
        return None
    return (now + timedelta(seconds=_recovery_backoff_seconds(attempts))).isoformat()


def _retry_due(run: RuntimeBillingRun, *, now: datetime) -> bool:
    raw = run.metadata.get("next_retry_at")
    if not raw:
        return True
    with contextlib.suppress(TypeError, ValueError):
        due = datetime.fromisoformat(str(raw))
        if due.tzinfo is None:
            due = due.replace(tzinfo=UTC)
        return due <= now
    return True


def _billing_error_details(error: BillingGatewayError) -> dict[str, Any]:
    payload = error.payload.get("error") if isinstance(error.payload, dict) else None
    details = payload.get("details") if isinstance(payload, dict) else None
    return details if isinstance(details, dict) else {}


def _capped_settlement_seconds(
    run: RuntimeBillingRun,
    runtime_seconds: int,
    error: BillingGatewayError,
) -> tuple[int | None, int]:
    details = _billing_error_details(error)
    try:
        reserved_units = int(details.get("reserved_units") or run.estimated_units or 0)
    except (TypeError, ValueError):
        reserved_units = int(run.estimated_units or 0)
    try:
        reported_units = int(details.get("runtime_units") or 0)
    except (TypeError, ValueError):
        reported_units = 0
    if reserved_units <= 0:
        return None, 0
    if reported_units > reserved_units and runtime_seconds > 0:
        capped = (reserved_units * runtime_seconds) // reported_units
    else:
        capped = min(runtime_seconds, reserved_units * 60)
    capped = min(runtime_seconds, max(0, capped))
    if capped >= runtime_seconds:
        return None, reserved_units
    return capped, reserved_units


def _billing_error_code(error: BillingGatewayError) -> str:
    payload = error.payload.get("error") if isinstance(error.payload, dict) else None
    return str(payload.get("code") if isinstance(payload, dict) else "runtime_billing_failed")


def _runtime_error(error: BillingGatewayError) -> AppException:
    payload = error.payload.get("error") if isinstance(error.payload, dict) else None
    payload = payload if isinstance(payload, dict) else {}
    return AppException(
        code=ErrorCode.FORBIDDEN if error.status_code < 500 else ErrorCode.INTERNAL_SERVER_ERROR,
        status_code=error.status_code,
        message=str(payload.get("message") or "Runtime reservation was denied"),
        details={
            "code": str(payload.get("code") or "runtime_reservation_denied"),
            "retryable": bool(payload.get("retryable", error.status_code >= 500)),
        },
    )


_runtime_metering_service: RuntimeMeteringService | None = None


def get_runtime_metering_service() -> RuntimeMeteringService:
    global _runtime_metering_service
    if _runtime_metering_service is None:
        _runtime_metering_service = RuntimeMeteringService()
    return _runtime_metering_service
