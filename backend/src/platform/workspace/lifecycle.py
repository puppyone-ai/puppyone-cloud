"""Provider-independent, durable workspace lifecycle and readiness.

HTTP records intent; background owners execute it under the existing SQL fence.
Connection health is checked independently of durable resource state.
"""

import asyncio
import logging
import time
from contextlib import suppress
from datetime import UTC, datetime

from src.config import settings
from src.exceptions import AppException
from src.infra.dependency_diagnostics import dependency_failure
from src.infra.execution.runner import run_blocking
from src.platform.billing.gateway import BillingGatewayError
from src.platform.billing.runtime import RuntimeReservationInactive
from src.platform.repository_policy import get_repository_policy
from src.platform.sandbox import (
    ComputerRequest,
    WorkspaceDiskLost,
    WorkspaceLink,
    binding_for_write,
    binding_profile,
    bound_provider,
    is_host_export_row,
    platform_family,
    prepare_reverse_tunnel_boot,
    profile_artifact,
    provider_queues,
    provisioning,
    publish_computer_revocation,
    require_link_affinity,
    revoke_host_export_grant_for,
    select_computer,
    supports_in_place_upgrade,
    workspace_providers,
    workspace_stage,
)
from src.shared_types.grants import ProjectAction

from .computer_preflight import compute_profile_id
from .errors import (
    BILLING_REFUSALS,
    WorkspaceError,
    access_failure,
    check_open_block,
    context_changed,
)
from .execution.runtime_contract import WorkspaceUnavailable, validate_runtime
from .execution.worker_port import WorkerDisconnected, WorkerLost
from .opening import awaiting_files

logger = logging.getLogger(__name__)

# A save gets a few tries inside one operation lease, then the pause goes on without it.
SAVE_ATTEMPTS = 3
SAVE_RETRY_SECONDS = 5
SAVE_BUDGET_SECONDS = 150
# Past this a pause stops retrying: the machine goes back to running, or to retained.
PAUSE_LIMIT_SECONDS = 600
# Bounded fast-path settlement window after the local outbox row is durably sealed.
FAST_PATH_SETTLEMENT_TIMEOUT_SECONDS = 5


async def schedule_post_ready_provisioning(
    service,
    row: dict,
    *,
    org_id: str | None = None,
    user_id: str | None = None,
    only_if_missing_desktop: bool = False,
) -> None:
    """Moment 2/3 workspace hook: rewrite ``plan.json`` with entitlement and schedule ``desktop``.

    Images with a Host mount receipt only need enrollment. Leave legacy machines alone.
    Never writes to ``cloud_workbenches``; errors never fail workspace open.
    """
    resource = row.get("resource") if isinstance(row, dict) else None
    image = provisioning.image_host_ready(row)
    if not image and not provisioning.is_layered_resource(resource):
        return
    channel_factory = getattr(service, "channel_factory", None)
    if not callable(channel_factory):
        return
    family = platform_family(row.get("binding"), resource)
    profile = binding_profile(row.get("binding"))
    skip_desktop = image
    if only_if_missing_desktop:
        layers_summary = resource.get("layers") if isinstance(resource, dict) else None
        target_desktop_id = provisioning.desktop_layer_id(family)
        desktop_state = (
            (layers_summary.get(target_desktop_id) or {}).get("state")
            if isinstance(layers_summary, dict) and target_desktop_id
            else None
        )
        if desktop_state in {"ready", "outdated"}:
            skip_desktop = True
    if skip_desktop:
        plan = provisioning.plan(profile, entitled=lambda _: False, platform=family)
        await _hand_host_enrollment(service, row, plan, channel_factory)
        return
    actor = user_id or row.get("user_id")
    entitled = False
    checker = getattr(service, "desktop_entitled", None)
    if callable(checker) and actor:
        try:
            entitled, _ = await checker(actor, org_id)
        except Exception:
            logger.debug(
                "post_ready_desktop_entitlement_check_failed",
                extra={"workbench_id": row.get("id"), "org_id": org_id},
            )
            entitled = False
    plan_payload = provisioning.plan(
        profile,
        entitled=lambda key: entitled if key == "desktop" else True,
        platform=family,
    )
    bg_ids = provisioning.background_layer_ids(plan_payload, platform=family)
    if bg_ids:
        provisioning.schedule_background(row, channel_factory, plan_payload, ids=bg_ids)
    else:
        provisioning.schedule_plan_sync(row, channel_factory, plan_payload)
    await _hand_host_enrollment(service, row, plan_payload, channel_factory)


async def _hand_host_enrollment(service, row: dict, plan_payload: dict, channel_factory) -> None:
    """ADR-025 decision A: a new cloud computer carries a PuppyOne Host, which
    enrolls itself. Until it has, each time the computer is ready it is handed
    a fresh one-time code; once it has, the Cloud has none to give."""
    layers = plan_payload.get("layers") or {}
    host_layer = layers.get("host") or layers.get("windows-host") or {}
    issue = getattr(service, "host_enrollment", None)
    if row.get("host_device_id") or not host_layer.get("allowed") or not callable(issue):
        return
    try:
        enrollment = await issue(row.get("user_id"), row.get("id"))
    except Exception as exc:
        logger.warning(
            "host_enrollment_not_issued",
            extra={"workbench_id": row.get("id"), "error": str(exc)[:200]},
        )
        return
    if enrollment:
        provisioning.schedule_host_enrollment(row, channel_factory, enrollment)


def meter_source(row):
    """Who a compute epoch works for, which decides whose hours it spends.

    An external Agent's machine and an automation's workspace run only for
    agents. A Personal BYO Agent VM runs for its owning member's BYO CLIs.
    The interactive default workspace serves a person; an agent chat
    inside it is metered separately by its run.
    """
    if row.get("workbench_kind") == "personal_agent":
        return "personal_agent"
    if row.get("agent_registration_id"):
        return "external_agent"
    if not row.get("is_default"):
        return "automation"
    return "workspace"


def meter_kind(row) -> str | None:
    """The catalog kind a computer's time is billed under, or None for legacy.

    With rolling computer billing every Cloud Computer is billed by the time
    it is on: a member's own Agent computer as ``computer.personal``, every
    Project computer (default, automation, external Agent) as
    ``computer.project``. Which kinds draw hours, and at what rate, is the
    PuppyPay catalog's decision.
    """
    if settings.RUNTIME_COMPUTER_BILLING != "rolling":
        return None
    if row.get("workbench_kind") == "personal_agent":
        return "computer.personal"
    return "computer.project"


def meter_profile(row) -> str:
    """The PuppyPay compute profile: OS family and machine size, e.g. ``linux-2c2g``."""
    if settings.RUNTIME_COMPUTER_BILLING != "rolling":
        return "standard"
    binding = row.get("binding") if isinstance(row.get("binding"), dict) else None
    try:
        guest = binding_profile(binding).guest
    except ValueError:
        return "standard"
    return compute_profile_id(platform_family(binding), guest.cpus, guest.memory_mb)


def meter_context(row, org_id) -> dict:
    """Billing context for one compute epoch's meter."""
    context = {
        "source": meter_source(row),
        "run_id": meter_id(row),
        "project_id": row["project_id"],
        "user_id": row["user_id"],
        "org_id": org_id,
        "maximum_runtime_units": meter_max_units(row),
    }
    kind = meter_kind(row)
    if kind is not None:
        context.update(
            billing_kind=kind,
            compute_profile=meter_profile(row),
            rolling=True,
        )
    return context


def meter_id(row):
    return f"cloud-workbench:{row['id']}:{row['generation']}:{row['compute_epoch']}"


class WorkbenchBillingConflict(WorkspaceError):
    def __init__(self, *, settled: bool):
        self.settled = settled
        super().__init__(409, {"code": "workbench_billing_conflict", "retryable": False})


async def check_meter(billing, row):
    run_id = meter_id(row)
    try:
        await billing.check_session(run_id)
    except RuntimeReservationInactive as exc:
        run = exc.run
        # Only a terminal record owned by this exact compute epoch can
        # authorize maintenance to pause it. Missing or late renewals cannot.
        settled = (
            run is not None
            and run.status == "settled"
            and run.run_id == run_id
            and bool(run.project_id)
            and run.project_id == row["project_id"]
            and bool(row["user_id"])
            and run.metadata.get("actor_id") == row["user_id"]
        )
        raise WorkbenchBillingConflict(settled=settled) from exc


def meter_max_units(row) -> int:
    """Upper-bound RU reservation for one compute epoch.

    Interactive default Workspaces (``workspace``) are metered cost-only without
    drawing credit and stay open across hours or days, so they must not use the
    10-minute default reservation ceiling. Charged agent/automation Workspaces
    reserve ``RUNTIME_AGENT_MAX_UNITS``.
    """
    if meter_source(row) == "workspace":
        return settings.RUNTIME_WORKSPACE_MAX_UNITS
    return settings.RUNTIME_AGENT_MAX_UNITS


def _billing_failure(exc):
    """A refusal at the internal meter says nothing about project membership."""
    details = (
        exc.payload.get("error")
        if isinstance(exc, BillingGatewayError)
        else getattr(exc, "details", None)
    )
    code = details.get("code") if isinstance(details, dict) else None
    if exc.status_code == 402:
        if code == "runtime_credit_insufficient":
            return "workbench_hours_exhausted", False
        return "workbench_plan_required", False
    if code == "runtime_run_in_progress":
        return "workbench_billing_pending", True
    if exc.status_code == 409:
        return "workbench_billing_conflict", False
    retryable = exc.status_code >= 500 or exc.status_code in {408, 429}
    if isinstance(details, dict) and details.get("retryable") is False:
        retryable = False
    return "workbench_billing_unavailable", retryable


def failure(exc):
    if isinstance(exc, WorkspaceUnavailable):
        return exc.code, exc.retryable
    status = getattr(exc, "status_code", None)
    details = getattr(exc, "details", None)
    code = details.get("code") if isinstance(details, dict) else None
    if (
        isinstance(exc, BillingGatewayError)
        or status == 402
        or (
            isinstance(exc, AppException)
            and isinstance(code, str)
            and code.startswith(("billing_", "runtime_run_"))
        )
    ):
        return _billing_failure(exc)
    if isinstance(exc, PermissionError) or status == 403:
        return "workbench_access_denied", False
    if status == 404:
        return "workbench_unavailable", False
    if status == 409:
        return "workbench_start_conflict", True
    if status == 429:
        return "workbench_busy", True
    if isinstance(exc, TimeoutError) or status in {408, 504}:
        return "workbench_start_timeout", True
    if isinstance(exc, WorkerLost):
        return "workbench_requires_recovery", False
    if status is not None:
        return "workbench_start_failed", status >= 500
    return "workbench_connection_unavailable", True


def requested_platform(row) -> str | None:
    """The operating system chosen when the computer was created; absent means Linux."""
    chosen = ((row or {}).get("sandbox_settings") or {}).get("platform")
    return None if chosen in (None, "linux") else chosen


def new_binding(provider, row=None, *, host_row=None, providers=None):
    """A new computer pins provider, Profile, catalog offering, and image metadata.

    Delegates provider, profile, and offering selection to the sandbox placement
    layer. Non-Host workbenches inherit their Project Host's persisted provider
    when ``host_row`` is supplied so existing Projects stay cleanly on their
    bound provider.
    """
    # An in-place profile change has a durable owner even when the global
    # deployment preference has changed.
    if host_row is None and row and row.get("state") != "retired" and row.get("binding"):
        host_row = row
    decision = select_computer(
        ComputerRequest(
            platform=requested_platform(row),
            project_id=(row or {}).get("project_id") if isinstance(row, dict) else None,
            user_id=(row or {}).get("user_id") if isinstance(row, dict) else None,
            host_row=host_row,
            row=row,
        ),
        default_provider_name=provider.name,
    )
    if decision.artifact is not None:
        return decision.binding()
    artifact_provider = provider
    if decision.provider != provider.name and callable(providers):
        artifact_provider = providers(decision.provider)
    artifact = profile_artifact(decision.profile, artifact_provider, decision.provider)
    return decision.binding(artifact)


def pending_snapshot(rows):
    """(count, age of the oldest request in seconds) for a pending-open listing."""
    now = datetime.now(UTC)
    ages = []
    for row in rows:
        with suppress(KeyError, TypeError, ValueError):
            ages.append((now - datetime.fromisoformat(row["updated_at"])).total_seconds())
    return len(rows), round(max(ages, default=0.0), 1)


class WorkbenchLifecycle:
    def __init__(self, service):
        self.service = service
        self.repository = service.repository
        self.transport, self.filesystem, self.billing = (
            service.transport,
            service.filesystem,
            service.billing,
        )
        self.channel_factory, self.providers = service.channel_factory, service.providers
        self.channels, self.check = service.channels, service.check
        self.checked_until = {}
        self.preflight_lock = asyncio.Lock()
        self.active = {}
        # Last poll of this pool's open queue: (pending requests, oldest age in seconds).
        self.pending_snapshot = (0, 0.0)

    @staticmethod
    def _prepare_tunnel_boot(row, host) -> None:
        prepare_reverse_tunnel_boot(
            host.runtime,
            host,
            binding=(row or {}).get("binding") if isinstance(row, dict) else None,
            resource=getattr(host, "resource", None),
        )

    @staticmethod
    def _clear_tunnel_boot(host) -> None:
        if hasattr(host, "tunnel_boot_env"):
            host.tunnel_boot_env = {}

    @staticmethod
    async def _revoke_tunnel(row, *, entire_workbench: bool = False) -> None:
        if not isinstance(row, dict) or not row.get("id"):
            return
        generation = None if entire_workbench else row.get("generation")
        await publish_computer_revocation(str(row["id"]), str(generation) if generation else None)

    def context(self, *args):
        return self.service.context(*args)

    async def _host_row_for(self, row):
        host_id = (row or {}).get("host_workbench_id") if isinstance(row, dict) else None
        if not host_id:
            return None
        getter = getattr(self.repository, "get", None)
        if not callable(getter):
            return None
        host_row = await run_blocking(getter, host_id)
        return host_row if isinstance(host_row, dict) else None

    async def preflight(self, row=None, *, connected=False):
        provider = self.providers(None)
        resolved_provider = provider
        try:
            host_row = None
            existing_binding = (
                (row or {}).get("binding") if (row or {}).get("state") != "retired" else None
            )
            if not existing_binding:
                host_row = await self._host_row_for(row)
            binding = existing_binding or new_binding(
                provider, row, host_row=host_row, providers=self.providers
            )
            if not existing_binding:
                binding = binding_for_write(binding)
            name = bound_provider(binding, (row or {}).get("resource") if existing_binding else None)
        except ValueError as exc:
            await provider.aclose()
            raise WorkspaceUnavailable("workbench_provider_not_configured") from exc
        if name not in workspace_providers(provider.name):
            await provider.aclose()
            raise WorkspaceUnavailable("workbench_provider_not_configured")
        if name != provider.name:
            await provider.aclose()
            resolved_provider = self.providers(name)
        cache_key = (name, binding.get("target_id"), binding["artifact"])
        try:
            if (
                not resolved_provider.capabilities.shared_workspace
                or not resolved_provider.capabilities.native_files
            ):
                raise ValueError("Workspace capabilities required")
            resolved_provider.validate(binding["artifact"], (row or {}).get("resource"))
            async with self.preflight_lock:
                # Existing resources are authenticated and checked by inspect /
                # resume itself. App/image preflight is only an allocation check;
                # repeating it in HTTP and worker adds no authorization fence.
                if (
                    not connected
                    and not (row or {}).get("resource")
                    and time.monotonic() >= self.checked_until.get(cache_key, 0)
                ):
                    async with asyncio.timeout(20):
                        await resolved_provider.preflight(binding["artifact"])
                    self.checked_until[cache_key] = time.monotonic() + 30
        except ValueError as exc:
            raise WorkspaceUnavailable("workbench_provider_not_configured") from exc
        except WorkspaceUnavailable:
            raise
        except Exception as exc:
            logger.warning(
                "workbench_provider_connection_failed",
                extra={
                    "dependency_failure": dependency_failure(exc, "workspace_provider"),
                },
            )
            raise WorkspaceUnavailable("workbench_connection_unavailable", retryable=True) from exc
        finally:
            await resolved_provider.aclose()
        if host_row and row.get("host_workbench_id"):
            current = await self._host_row_for(row)
            if not current or any(current.get(key) != host_row.get(key) for key in ("generation", "binding")):
                raise WorkspaceUnavailable("workbench_host_unavailable", retryable=True)
        return binding

    async def ready(self, row):
        async with self.channels.borrow(row) as host:
            await self.filesystem.operation(host, {"action": "list", "path": ""})

    async def request(self, user, project, row=None):
        try:
            return await self._request(user, project, row)
        except Exception as exc:
            if not context_changed(exc):
                raise
        # Provider preflight can take seconds between reading authorization and
        # recording intent. A membership or access change in that window moves
        # the revision; decide once more on fresh facts instead of failing the
        # open. Every step before the recorded intent is safe to repeat.
        return await self._request(user, project, row)

    async def _request(self, user, project, row):
        context, _ = await run_blocking(self.context, user, project, ProjectAction.AGENT_RUN)
        row = (
            row
            or context["workbench"]
            or await run_blocking(self.repository.default, user, project, context["revision"])
        )
        shared_default = bool(row.get("is_default")) and not row.get("agent_registration_id")
        if row["project_id"] != project or (not shared_default and row["user_id"] != user):
            raise PermissionError("Workbench ownership mismatch")
        check_open_block(row)
        user_kw = {"user": user} if user != row["user_id"] else {}
        binding = await self.preflight(
            row, connected=row["state"] == "running" and self.channels.is_healthy(row)
        )
        if row["state"] == "running":
            try:
                row = await run_blocking(
                    self.repository.activity, row, context["revision"], **user_kw
                )
                async with asyncio.timeout(35):
                    with workspace_stage("opening.files_ready"):
                        await self.ready(row)
                # Recheck the same identity/epoch and current authorization
                # after potentially slow network I/O, before reporting ready.
                await self.check(row, **user_kw)
            except WorkerLost as exc:
                # Compute is gone and the disk is the workspace: maintenance
                # pauses it within one pass, and the retried open recreates
                # compute on the same disk.
                raise WorkspaceUnavailable("workbench_preparing", retryable=True) from exc
            except (WorkerDisconnected, TimeoutError) as exc:
                code, retryable = failure(exc)
                raise WorkspaceUnavailable(code, retryable=retryable) from exc
            return row
        opened = await run_blocking(
            self.repository.request_open,
            row,
            binding,
            context["revision"],
            settings.AGENT_WORKER_POOL,
            **user_kw,
        )
        # The fenced request may have observed a newer state during preflight.
        check_open_block(opened)
        if (
            isinstance(opened, dict)
            and row.get("generation")
            and opened.get("generation")
            and opened["generation"] != row["generation"]
        ):
            await self._revoke_tunnel(row)
        return opened

    async def ensure_running(self, run, row, *, base=None):
        row = await self.request(run["user_id"], run["project_id"], row)
        # Agent and internal callers wait; only the lifecycle worker performs I/O.
        async with asyncio.timeout(620):
            while row["state"] != "running" or row.get("open_requested"):
                if row.get("operation_error"):
                    raise WorkspaceUnavailable(
                        row["operation_error"], retryable=row.get("operation_retryable", False)
                    )
                # The start path readies a Workspace that has no Editor to hand it to.
                if row.get("is_default") and awaiting_files(row):
                    row, _ = await self.service.opening.prepare(
                        run["user_id"], run["project_id"], row["generation"]
                    )
                    break
                await asyncio.sleep(0.25)
                row = await run_blocking(self.repository.get, row["id"])
            user_kw = {"user": run["user_id"]} if run["user_id"] != row["user_id"] else {}
            await self.check(row, **user_kw)
            await self.ready(row)
            return row

    async def progress(self, row, phase):
        await run_blocking(self.repository.progress, row, phase)

    async def execute(self, original):
        deadline = datetime.fromisoformat(original["open_deadline"])
        remaining = (deadline - datetime.now(UTC)).total_seconds()
        if remaining <= 0:
            await run_blocking(self.repository.expire_open, original)
            return
        if original["state"] == "pausing":
            return  # The same lifecycle's maintenance finishes pause before wake.
        with workspace_stage("opening.claim"):
            claimed = await run_blocking(self.repository.begin_open, original)
        if not claimed["acquired"]:
            return
        row = claimed["workbench"]

        async def heartbeat():
            while True:
                await asyncio.sleep(30)
                current = await run_blocking(self.repository.get, row["id"])
                if current["operation_id"] != row["operation_id"] or not current["open_requested"]:
                    raise WorkspaceUnavailable("workbench_operation_replaced")
                await self.progress(current, current["operation_phase"])

        async def start():
            async with asyncio.timeout(remaining):
                grant = self.service.authorization.authorize_facts(
                    claimed["facts"], row["project_id"], row["user_id"], ProjectAction.AGENT_RUN
                )
                await self.preflight(row)
                return await self._start(row, grant)

        operation, heartbeat_task = asyncio.create_task(start()), asyncio.create_task(heartbeat())
        try:
            done, _ = await asyncio.wait(
                [operation, heartbeat_task], return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                task.result()
        except asyncio.CancelledError:
            # A successor can resolve the persisted allocation after lease expiry.
            raise
        except Exception as exc:
            code, retryable = failure(exc)
            self.checked_until.clear()
            current = await run_blocking(self.repository.get, row["id"])
            if (
                current
                and current.get("open_requested")
                and current["operation_id"] == row["operation_id"]
            ):
                with suppress(Exception):
                    await run_blocking(self.repository.progress, current, "failed", code, retryable)
            logger.exception(
                "workbench_start_failed",
                extra={
                    "workbench_open": {
                        "stage": "start",
                        "project_id": row.get("project_id"),
                        "workbench_id": row["id"],
                        "operation_id": row.get("operation_id"),
                        "code": code,
                        "retryable": retryable,
                        "error_type": type(exc).__name__,
                    }
                },
            )
        finally:
            operation.cancel()
            heartbeat_task.cancel()
            await asyncio.gather(operation, heartbeat_task, return_exceptions=True)
            await self.billing.detach_session(meter_id(row))

    async def serve(self, *, stop=None, grace=0):
        """Execute this pool's pending open requests until ``stop`` is set.

        After stop, in-flight operations get ``grace`` seconds; cancellation
        leaves the durable intent for a successor after its operation lease.
        """

        async def run(row):
            try:
                await self.execute(row)
            except asyncio.CancelledError:
                raise
            except Exception:
                self.checked_until.clear()
                logger.exception("workbench_dispatch_failed", extra={"workbench_id": row["id"]})

        try:
            while stop is None or not stop.is_set():
                try:
                    # Failed credentials are recorded on the claimed operation;
                    # they must not strand every pending request in the queue.
                    provider = self.providers(None)
                    rows = []
                    for name in provider_queues(workspace_providers(provider.name)):
                        rows.extend(
                            await run_blocking(
                                self.repository.pending, name, settings.AGENT_WORKER_POOL
                            )
                        )
                    rows.sort(
                        key=lambda row: (
                            not bool(row.get("is_default")),
                            row.get("updated_at", ""),
                            row["id"],
                        )
                    )
                    self.pending_snapshot = pending_snapshot(rows)
                    for row in rows:
                        # Reserve extra capacity for Project default Host VMs so
                        # Tier 2 Agent VMs waiting on their Host can never starve it.
                        cap = 8 if row.get("is_default") else 4
                        if row["id"] not in self.active and len(self.active) < cap:
                            task = asyncio.create_task(run(row))
                            self.active[row["id"]] = task
                            task.add_done_callback(
                                lambda _, identity=row["id"]: self.active.pop(identity, None)
                            )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    self.checked_until.clear()
                    logger.exception("workbench_provider_preflight_failed")
                    await asyncio.sleep(5)
                await asyncio.sleep(0.5)
            if self.active and grace > 0:
                await asyncio.wait(list(self.active.values()), timeout=grace)
        finally:
            tasks = list(self.active.values())
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def ensure_host_running(self, agent_row):
        """Ensure the Project default Host Workspace is running before mounting over the internal service."""
        host_id = agent_row.get("host_workbench_id")
        host_row = await run_blocking(self.repository.get, host_id) if host_id else None
        if not host_row or host_row.get("owner_deleted_at"):
            raise WorkspaceUnavailable("workbench_host_unavailable", retryable=False)
        if host_row["state"] != "running" or host_row.get("open_requested"):
            host_row = await self.ensure_running(
                {"user_id": agent_row["user_id"], "project_id": agent_row["project_id"]},
                host_row,
            )
        return host_row

    async def ensure_host_export_mounted(self, agent_row, *, agent_host=None, host_row=None):
        """Start the Host VM exporter, grant this Agent's key (+ Sprites ServiceGrant), and mount /workspace/repo."""
        host_row = host_row or await self.ensure_host_running(agent_row)
        require_link_affinity(host_row, agent_row)
        protocol = settings.CLOUD_AGENT_HOST_EXPORT_PROTOCOL
        project_host = self.channel_factory(host_row)
        owned_agent = agent_host is None
        agent_channel = agent_host or self.channel_factory(agent_row)
        grant_id = None
        try:
            await project_host.connect()
            host_cap = await project_host.control("capabilities")
            if host_cap.get("host_export") != 1:
                raise WorkspaceUnavailable("workbench_host_export_unsupported", retryable=False)

            link = WorkspaceLink.for_host(project_host.runtime, host_row)
            export_info = await project_host.control("host-export-start", link.start_params(protocol))

            if owned_agent:
                await agent_channel.connect()
            agent_cap = await agent_channel.control("capabilities")
            validate_runtime(agent_cap.get("runtime"))
            if agent_cap.get("host_export") != 1:
                raise WorkspaceUnavailable("workbench_host_export_unsupported", retryable=False)

            client_key = await agent_channel.control("host-export-client-key")
            grant_id = await link.grant(agent_row["id"], agent_channel.resource)
            grant_payload = {
                "agent_id": agent_row["id"],
                "public_key": client_key["public_key"],
                "protocol": export_info["protocol"],
                "transport": link.transport,
            }
            await project_host.control("host-export-grant", grant_payload)

            target_host, target_port = link.address()
            mount_payload = {
                "protocol": export_info["protocol"],
                "host_ip": target_host,
                "port": target_port,
                "host_public_key": export_info["host_public_key"],
                "export_path": export_info["export_path"],
                "target_ref": "refs/heads/workspace",
            }
            mount_payload["transport"] = link.transport
            mount_info = await agent_channel.control("host-export-mount", mount_payload)
            receipt = {
                "host_workbench_id": host_row["id"],
                "host_generation": host_row["generation"],
                "host_compute_epoch": host_row.get("compute_epoch"),
                "protocol": export_info["protocol"],
                "host_ip": target_host,
                "transport": link.transport,
                "port": target_port,
                "grant_id": grant_id,
                "fstype": mount_info.get("fstype"),
                "reused": bool(mount_info.get("reused")),
            }
            if (
                agent_row.get("workbench_kind") == "personal_agent"
                and mount_info.get("host_bootstrap") == 1
            ):
                receipt["host_bootstrap"] = 1
            return receipt
        except (Exception, asyncio.CancelledError):
            # A failed mount has no durable receipt for the normal revoke path.
            if grant_id:
                with suppress(Exception):
                    async with asyncio.timeout(10):
                        await link.revoke(grant_id)
                with suppress(Exception):
                    async with asyncio.timeout(10):
                        await project_host.control("host-export-revoke", {"agent_id": agent_row["id"], "protocol": protocol})
            raise
        finally:
            await project_host.close()
            if owned_agent:
                await agent_channel.close()

    async def revoke_host_export_agent(self, agent_row):
        """Best-effort revoke one Tier 2 Agent's provider ServiceGrant + Host SSH key & tunnel."""
        if not is_host_export_row(agent_row):
            return
        host_export = (agent_row.get("resource") or {}).get("host_export") or {}
        grant_id = host_export.get("grant_id")
        if grant_id:
            agent_provider_name = (agent_row.get("binding") or {}).get("provider") or (
                agent_row.get("resource") or {}
            ).get("provider")
            if agent_provider_name:
                provider = None
                try:
                    provider = self.providers(bound_provider(agent_row.get("binding"), agent_row.get("resource")))
                    async with asyncio.timeout(15):
                        await revoke_host_export_grant_for(
                            provider,
                            grant_id,
                            binding=agent_row.get("binding"),
                            resource=agent_row.get("resource"),
                        )
                except Exception:
                    logger.warning(
                        "host_export_service_grant_revoke_skipped",
                        extra={"workbench_id": agent_row["id"], "grant_id": grant_id},
                        exc_info=True,
                    )
                finally:
                    if provider is not None:
                        with suppress(Exception):
                            await provider.aclose()

        host_row = await run_blocking(self.repository.get, agent_row["host_workbench_id"])
        if not host_row or host_row.get("owner_deleted_at") or host_row.get("state") != "running":
            return
        project_host = self.channel_factory(host_row)
        try:
            async with asyncio.timeout(15):
                await project_host.connect()
                await project_host.control(
                    "host-export-revoke",
                    {
                        "agent_id": agent_row["id"],
                        "protocol": host_export.get("protocol"),
                    },
                )
        except Exception:
            logger.warning(
                "host_export_revoke_skipped",
                extra={"workbench_id": agent_row["id"], "host_workbench_id": host_row["id"]},
                exc_info=True,
            )
        finally:
            with suppress(Exception):
                await project_host.close()

    async def revoke_member_personal_agents(self, project_id: str, user_id: str) -> int:
        """Immediately revoke all Tier 2 NFS mount tunnels for a removed Project member."""
        rows = await run_blocking(self.repository.personal_agents_for_member, project_id, user_id)
        revoked = 0
        for row in rows or ():
            await self.revoke_host_export_agent(row)
            revoked += 1
        return revoked

    async def revoke_org_member_personal_agents(self, org_id: str, user_id: str) -> int:
        """Immediately revoke all Tier 2 NFS mount tunnels across an Org for a removed member."""
        rows = await run_blocking(self.repository.personal_agents_for_org_member, org_id, user_id)
        revoked = 0
        for row in rows or ():
            await self.revoke_host_export_agent(row)
            revoked += 1
        return revoked

    async def _start(self, row, grant):
        host = self.channel_factory(row)
        try:
            return await self._start_host(row, grant, host)
        finally:
            await host.close()

    async def _start_host(self, row, grant, host):
        # One meter per compute epoch, shared by every Chat and file channel.
        audit_context = meter_context(row, grant.org_id)
        try:
            await self.billing.ensure_session(audit_context=audit_context)
            await self.billing.check_session(meter_id(row))
        except ValueError as exc:
            # A mismatched or expired meter cannot be resumed safely.
            raise WorkspaceUnavailable("workbench_billing_conflict") from exc
        except (AppException, BillingGatewayError) as exc:
            code, retryable = _billing_failure(exc)
            raise WorkspaceUnavailable(code, retryable=retryable) from exc
        if is_host_export_row(row):
            return await self._start_host_export(row, grant, host)
        was_allocating = row["state"] == "allocating"
        if row["state"] == "allocating":
            fresh = row["resource"] is None
            if fresh:
                if (
                    row.get("is_default")
                    and not row.get("agent_registration_id")
                    and get_repository_policy().backup.target == "project"
                ):
                    source = await run_blocking(self.transport.describe, row["project_id"], grant)
                else:
                    target = await run_blocking(
                        self.transport.describe,
                        row["project_id"],
                        grant,
                        target_ref=row["target_ref"],
                    )
                    source = (
                        target
                        if target["expected_oid"]
                        else await run_blocking(self.transport.describe, row["project_id"], grant)
                    )
                host.resource["initialization"] = {
                    "project_id": row["project_id"],
                    "object_format": source["object_format"],
                    "target_ref": row["target_ref"],
                    "source_ref": source["target_ref"],
                    "base_oid": source["expected_oid"],
                    "readonly": False,
                }
                host.resource["git_base"] = source
                # Allocation intent, seed and exact generation survive response loss.
                row = await run_blocking(
                    self.repository.transition, row, "allocating", host.resource
                )
                await host.create()
                row = await run_blocking(
                    self.repository.transition, row, "allocating", host.resource
                )
            else:
                matches = await host.runtime.resolve(host.resource)
                if len(matches) != 1:
                    raise WorkerDisconnected(
                        "Allocation outcome is ambiguous; preserve the original intent"
                    )
                host.resource = matches[0]
                # Recovered intents carry the original pinned artifact.
                self._prepare_tunnel_boot(row, host)
                try:
                    await host.runtime.resume(host)
                finally:
                    self._clear_tunnel_boot(host)
        elif row["state"] == "resuming":
            row = await self._resume_or_upgrade(row, host)
        else:
            raise WorkerDisconnected("Workspace lifecycle transition is not startable")

        async def exchange(frame):
            if "git-receive-pack" in frame.get("path", ""):
                raise PermissionError("Workspace initialization has no publication capability")
            _, current = await run_blocking(
                self.context, row["user_id"], row["project_id"], ProjectAction.CONTENT_READ
            )
            return await self.transport.exchange(
                row["project_id"], current, frame, base=host.resource["git_base"]
            )

        if row["state"] == "allocating":
            host.git_handler = exchange
            await self.progress(row, "connecting")
            await host._open_control()
            capability = await host.control("capabilities")
            validate_runtime(capability.get("runtime"))
            if capability.get("workbench_lifecycle") != 1:
                raise RuntimeError("Workspace artifact does not implement lifecycle initialization")
            await self.progress(row, "initializing")
            await host.control("initialize", host.resource["initialization"])
            # A resource without this mark has no working directory to go back to.
            host.resource["initialized"] = True
            row = await run_blocking(self.repository.transition, row, "allocating", host.resource)
        # Resume is proved by the file service's hello + real root read, on the
        # consuming connection. Do not create two disposable worker SSH channels.
        await self.progress(row, "checking_files")
        if not row.get("is_default"):
            # Automation is consumed in its worker, so its file connection is
            # already owned by that consumer; there is no HTTP handoff.
            await self.ready({**row, "resource": host.resource})
            await run_blocking(
                self.context, row["user_id"], row["project_id"], ProjectAction.AGENT_RUN
            )
            ready_row = await run_blocking(self.repository.ready, row, host.resource)
            await schedule_post_ready_provisioning(
                self.service,
                ready_row,
                org_id=getattr(grant, "org_id", None),
                user_id=row["user_id"],
                only_if_missing_desktop=not was_allocating,
            )
            return ready_row
        return row

    async def _start_host_export(self, row, grant, host):
        """Start/resume an isolated Tier 2 Agent VM mounted onto the Project Host VM's disk."""
        host_row = await self.ensure_host_running(row)
        require_link_affinity(host_row, row)
        host_resource = host_row.get("resource") or {}
        host_app = host_resource.get("app")
        host_cluster = host_resource.get("cluster")
        was_allocating = row["state"] == "allocating"
        if row["state"] == "allocating":
            fresh = row["resource"] is None
            if fresh:
                if host_app:
                    host.resource["app"] = host_app
                if host_cluster:
                    host.resource["cluster"] = host_cluster
                host.resource["host_workbench_id"] = host_row["id"]
                row = await run_blocking(
                    self.repository.transition, row, "allocating", host.resource
                )
                await host.create()
                row = await run_blocking(
                    self.repository.transition, row, "allocating", host.resource
                )
            else:
                matches = await host.runtime.resolve(host.resource)
                if len(matches) != 1:
                    raise WorkerDisconnected(
                        "Allocation outcome is ambiguous; preserve the original intent"
                    )
                host.resource = matches[0]
                self._prepare_tunnel_boot(row, host)
                try:
                    await host.runtime.resume(host)
                finally:
                    self._clear_tunnel_boot(host)
        elif row["state"] == "resuming":
            row = await self._resume_or_upgrade(row, host)
        else:
            raise WorkerDisconnected("Workspace lifecycle transition is not startable")

        await host._open_control()
        await self.progress(row, "connecting")
        await self.progress(row, "initializing")
        mount_receipt = await self.ensure_host_export_mounted(
            row, agent_host=host, host_row=host_row
        )
        host.resource["initialized"] = True
        host.resource["host_export"] = mount_receipt
        row = await run_blocking(self.repository.transition, row, row["state"], host.resource)
        await self.progress(row, "checking_files")
        await self.ready({**row, "resource": host.resource})
        await run_blocking(self.context, row["user_id"], row["project_id"], ProjectAction.AGENT_RUN)
        ready_row = await run_blocking(self.repository.ready, row, host.resource)
        await schedule_post_ready_provisioning(
            self.service,
            ready_row,
            org_id=getattr(grant, "org_id", None),
            user_id=row["user_id"],
            only_if_missing_desktop=not was_allocating,
        )
        return ready_row

    async def _resume_or_upgrade(self, row, host):
        """Resume an existing paused workbench without deleting or forcibly
        upgrading healthy machines when the global sandbox image digest changes.

        Existing machines stay pinned to their working image until the user
        explicitly requests a profile/settings change (`apply_profile`) or
        creates a new workspace. Only a confirmed lost machine (`WorkerLost`)
        recreates compute on the surviving persistent disk.
        """
        self._prepare_tunnel_boot(row, host)
        try:
            try:
                await host.runtime.resume(host)
            finally:
                self._clear_tunnel_boot(host)
        except WorkerLost:
            row = await self._recreate(row, host)
        return row

    async def _recreate(self, row, host):
        """Compute is replaceable; the disk is the workspace.

        The intent is persisted before the provider call, so a lost create reply
        is adopted by exact generation metadata on the next attempt, never
        duplicated. Only a confirmed missing disk retires the generation.
        """
        intent = {**host.resource, "allocation_pending": True, "image_id": host.artifact}
        row = await run_blocking(self.repository.transition, row, "resuming", intent)
        host.resource = intent
        try:
            with workspace_stage("opening.recreate_compute"):
                self._prepare_tunnel_boot(row, host)
                try:
                    await host.runtime.recreate(host)
                finally:
                    self._clear_tunnel_boot(host)
        except WorkspaceDiskLost:
            await run_blocking(self.repository.disk_lost, row)
            await self._revoke_tunnel(row)
            logger.warning("workbench_disk_lost", extra={"workbench_id": row["id"]})
            raise WorkspaceUnavailable("workbench_disk_lost", retryable=True) from None
        logger.warning("workbench_compute_recreated", extra={"workbench_id": row["id"]})
        return await run_blocking(self.repository.transition, row, "resuming", host.resource)

    async def apply_profile(self, row, *, user=None, refresh_artifact: bool = False):
        """Upgrade an existing Cloud Computer's sandbox image/profile in place
        while preserving its persistent workspace disk (zero file loss).

        Refuses to interrupt active Agent runs/tasks (`409 workbench_busy`).
        When ``refresh_artifact`` is True, also refreshes legacy pre-unified
        bindings whose pinned digest differs from the current unified image.
        """
        if row.get("state") == "retired" or row.get("resource") is None:
            return row
        provider = self.providers(bound_provider(row.get("binding"), row.get("resource")))
        try:
            target_binding = new_binding(provider, row)
        except ValueError as exc:
            raise WorkspaceError(
                503,
                {
                    "code": "workbench_desktop_image_unavailable",
                    "message": str(exc),
                },
            ) from exc
        finally:
            await provider.aclose()

        current_binding = row.get("binding") or {}
        same_profile = binding_profile(current_binding).id == target_binding["profile"]
        same_artifact = current_binding.get("artifact") == target_binding["artifact"]
        if same_profile and (not refresh_artifact or same_artifact):
            return row
        if row["state"] not in {"running", "paused"}:
            raise WorkspaceError(
                409,
                {
                    "code": "workbench_transition_in_progress",
                    "message": "Wait for the Cloud Computer to finish starting or pausing",
                    "retryable": True,
                },
            )
        busy_check = getattr(self.repository, "has_active_occupants", None) or getattr(
            self.repository, "has_active_runs", None
        )
        if callable(busy_check) and await run_blocking(busy_check, row):
            raise WorkspaceError(
                409,
                {
                    "code": "workbench_busy",
                    "message": "Active tasks are running on this Cloud Computer",
                },
            )
        current_provider = current_binding.get("provider")
        if current_provider != target_binding["provider"]:
            raise WorkspaceError(
                409,
                {
                    "code": "workbench_provider_upgrade_unsupported",
                    "message": "This Cloud Computer cannot be upgraded in place across providers",
                },
            )

        target_provider = self.providers(target_binding["provider"])
        try:
            if not supports_in_place_upgrade(
                target_provider, binding=target_binding, resource=row.get("resource")
            ):
                raise WorkspaceError(
                    409,
                    {
                        "code": "workbench_provider_upgrade_unsupported",
                        "message": "This provider does not support in-place profile upgrades",
                    },
                )
            await target_provider.preflight(target_binding["artifact"])
        except ValueError as exc:
            raise WorkspaceError(
                503,
                {"code": "workbench_desktop_image_unavailable", "message": str(exc)},
            ) from exc
        finally:
            await target_provider.aclose()

        if row["state"] == "running" and not is_host_export_row(row):
            with suppress(Exception):
                await self._save_work(row, on_pause=False)
            get_row = getattr(self.repository, "get", None)
            if callable(get_row):
                refreshed = await run_blocking(get_row, row["id"])
                if isinstance(refreshed, dict) and refreshed.get("generation") == row.get(
                    "generation"
                ):
                    row = refreshed
        await self.channels.invalidate(row["id"])

        upgraded_resource = {
            **row["resource"],
            "image_id": target_binding["artifact"],
        }
        upgraded_resource.pop("template", None)
        upgraded_row = {
            **row,
            "binding": target_binding,
            "resource": upgraded_resource,
        }
        host = self.channel_factory(upgraded_row)
        upgrade_started = time.monotonic()
        try:
            try:
                self._prepare_tunnel_boot(upgraded_row, host)
                try:
                    await host.runtime.replace_compute(host)
                finally:
                    self._clear_tunnel_boot(host)
            except (
                ConnectionError,
                WorkerDisconnected,
                TimeoutError,
                OSError,
                WorkspaceUnavailable,
            ) as exc:
                if isinstance(exc, WorkspaceUnavailable):
                    code = exc.code
                    retryable = bool(exc.retryable)
                elif isinstance(exc, TimeoutError):
                    code = "workbench_connection_timeout"
                    retryable = True
                else:
                    code = "workbench_connection_unavailable"
                    retryable = True
                logger.warning(
                    "workbench_profile_upgrade_failed",
                    extra={
                        "workbench_open": {
                            "stage": "replace_compute",
                            "project_id": row.get("project_id"),
                            "workbench_id": row["id"],
                            "code": code,
                            "retryable": retryable,
                            "error_type": type(exc).__name__,
                            "elapsed_ms": int((time.monotonic() - upgrade_started) * 1000),
                        }
                    },
                )
                raise WorkspaceError(
                    503,
                    {"code": code, "stage": "replace_compute", "retryable": retryable},
                ) from exc
            updated = await run_blocking(
                self.repository.update_binding_and_resource,
                row,
                target_binding,
                host.resource,
            )
        finally:
            await host.runtime.aclose()

        if updated.get("state") == "running":
            # The runtime may start before workspace services finish booting. Retry transient transport errors on
            # the idempotent host-export remount and file-service readiness check
            # so callers do not receive spurious 503s or leave /workspace/repo
            # unmounted after an in-place image upgrade.
            settle_delays = (0.0, 1.0, 2.0, 3.0)
            active_stage = "verify_files_ready"
            for idx, delay in enumerate(settle_delays):
                if delay > 0:
                    await asyncio.sleep(delay)
                try:
                    if is_host_export_row(updated):
                        active_stage = "ensure_host_running"
                        host_row = await self.ensure_host_running(updated)
                        active_stage = "remount_host_export"
                        mount_receipt = await self.ensure_host_export_mounted(
                            updated, host_row=host_row
                        )
                        remounted_resource = {
                            **(updated.get("resource") or {}),
                            "host_export": mount_receipt,
                        }
                        updated = await run_blocking(
                            self.repository.update_binding_and_resource,
                            updated,
                            target_binding,
                            remounted_resource,
                        )
                    active_stage = "verify_files_ready"
                    await self.ready(updated)
                    break
                except (
                    ConnectionError,
                    WorkerDisconnected,
                    TimeoutError,
                    OSError,
                    WorkspaceUnavailable,
                ) as exc:
                    if isinstance(exc, WorkspaceUnavailable) and not exc.retryable:
                        raise WorkspaceError(
                            503,
                            {"code": exc.code, "stage": active_stage, "retryable": False},
                        ) from exc
                    if idx + 1 == len(settle_delays):
                        code = (
                            exc.code
                            if isinstance(exc, WorkspaceUnavailable)
                            else (
                                "workbench_connection_timeout"
                                if isinstance(exc, TimeoutError)
                                else "workbench_connection_unavailable"
                            )
                        )
                        logger.warning(
                            "workbench_profile_upgrade_failed",
                            extra={
                                "workbench_open": {
                                    "stage": active_stage,
                                    "project_id": updated.get("project_id"),
                                    "workbench_id": updated["id"],
                                    "code": code,
                                    "retryable": True,
                                    "attempts": idx + 1,
                                    "error_type": type(exc).__name__,
                                    "elapsed_ms": int((time.monotonic() - upgrade_started) * 1000),
                                }
                            },
                        )
                        raise WorkspaceError(
                            503,
                            {"code": code, "stage": active_stage, "retryable": True},
                        ) from exc
        elif updated.get("state") == "paused":
            updated = await self.service.request_open(
                user or updated["user_id"], updated["project_id"], updated
            )
        logger.info(
            "workbench_profile_upgraded",
            extra={
                "workbench_id": row["id"],
                "from_profile": binding_profile(current_binding).id,
                "to_profile": target_binding["profile"],
            },
        )
        return updated

    async def _seal_billing(self, row) -> None:
        """Freeze usage durably in local PostgreSQL before releasing the control plane."""
        if settings.RUNTIME_METERING_MODE == "disabled":
            return
        seal = getattr(self.billing, "seal_session", None)
        if callable(seal):
            await seal(meter_id(row))

    async def _try_settle_billing(self, row) -> None:
        """Best-effort fast-path settlement after the workspace transition is durable.

        The outbox row is already sealed in PostgreSQL, so transport failures,
        timeouts, or PuppyPay outages never block ``paused`` / ``retired``;
        ``RuntimeMeteringService.recover_once()`` settles deferred rows with
        exponential backoff.
        """
        if settings.RUNTIME_METERING_MODE == "disabled":
            return
        run_id = meter_id(row)
        try:
            async with asyncio.timeout(FAST_PATH_SETTLEMENT_TIMEOUT_SECONDS):
                settled = await self.billing.finish_session(run_id, retry=True)
        except Exception:
            logger.warning(
                "workbench_settlement_deferred_to_outbox",
                extra={"workbench_id": row["id"], "run_id": run_id},
                exc_info=True,
            )
            return
        if not settled:
            logger.warning(
                "workbench_settlement_deferred_to_outbox",
                extra={"workbench_id": row["id"], "run_id": run_id},
            )

    async def _seal_cancel_billing(self, row) -> None:
        """Record cancellation intent locally before retiring a never-started workspace."""
        if settings.RUNTIME_METERING_MODE == "disabled":
            return
        seal_cancel = getattr(self.billing, "seal_cancel_session", None)
        if callable(seal_cancel):
            await seal_cancel(meter_id(row))

    async def _try_cancel_billing(self, row) -> None:
        """Best-effort fast-path cancellation after local cancel intent is durable."""
        if settings.RUNTIME_METERING_MODE == "disabled":
            return
        run_id = meter_id(row)
        try:
            async with asyncio.timeout(FAST_PATH_SETTLEMENT_TIMEOUT_SECONDS):
                await self.billing.cancel_session(run_id, retry=True)
        except TypeError:
            # Test fakes or older wrappers may not accept ``retry``.
            try:
                async with asyncio.timeout(FAST_PATH_SETTLEMENT_TIMEOUT_SECONDS):
                    await self.billing.cancel_session(run_id)
            except Exception:
                logger.warning(
                    "workbench_cancellation_deferred_to_outbox",
                    extra={"workbench_id": row["id"], "run_id": run_id},
                    exc_info=True,
                )
        except Exception:
            logger.warning(
                "workbench_cancellation_deferred_to_outbox",
                extra={"workbench_id": row["id"], "run_id": run_id},
                exc_info=True,
            )

    async def destroy(self, row):
        """Destroy compute and disk: the owner was deleted, or the work is on its branch."""
        await self.channels.invalidate(row["id"])
        await self._revoke_tunnel(row, entire_workbench=bool(row.get("owner_deleted_at")))
        if is_host_export_row(row):
            await self.revoke_host_export_agent(row)
        if row["resource"] is not None:
            host = self.channel_factory(row)
            try:
                await host.runtime.destroy_workspace(row["resource"])
            finally:
                await host.runtime.aclose()
        await self._seal_billing(row)
        await run_blocking(self.repository.transition, row, "retired")
        logger.info("workbench_destroyed", extra={"workbench_id": row["id"]})
        await self._try_settle_billing(row)

    async def _preserve_failed_start(self, row):
        """Bring a failed start to rest, then out of retained once it can be checked.

        Only what cannot be checked stays retained, and every pass reports it.
        """
        host = self.channel_factory(row)
        try:
            if row["resource"] is None or self._never_created(row):
                # Intent is persisted before allocation, so no provider resource exists.
                if row["resource"] is not None and await host.runtime.resolve(host.resource):
                    raise WorkerDisconnected("Allocation outcome requires reconciliation")
                await self._seal_cancel_billing(row)
                next_state = "retired" if row["state"] == "retained" else "retained"
                transitioned = await run_blocking(
                    self.repository.transition,
                    row,
                    next_state,
                )
                if (
                    row["state"] == "allocating"
                    and row["resource"] is None
                    and row.get("operation_error") in BILLING_REFUSALS
                ):
                    # Admission was refused before persisting any provider intent.
                    # Finish the existing fenced path in this pass, without waiting
                    # for the new retained lease to expire. Never shortcut a disk.
                    await run_blocking(self.repository.transition, transitioned, "retired")
                    next_state = "retired"
                if next_state == "retired":
                    await self._revoke_tunnel(row)
                await self._try_cancel_billing(row)
                return
            matches = await host.runtime.resolve(host.resource)
            if len(matches) != 1:
                # Keep reconciling a possibly late allocation. Absence after a
                # timeout is not permission to create a second empty workspace.
                logger.error("workspace_requires_operator", extra={"workbench_id": row["id"]})
                raise WorkerDisconnected("Allocation outcome requires reconciliation")
            host.resource = matches[0]
            if row["state"] == "resuming":
                host.resource["initialized"] = True  # Only an initialized disk resumes.
            result = await host.runtime.pause_resource(host)
            host.resource["preservation"] = result.receipt(host.resource)
            await self._seal_billing(row)
            if row["state"] != "retained":
                await run_blocking(self.repository.transition, row, "retained", host.resource)
            elif host.resource.get("initialized"):
                # The one original resource is confirmed stopped: an ordinary paused disk.
                paused = await run_blocking(
                    self.repository.transition, row, "paused", host.resource
                )
                await run_blocking(self.repository.progress, paused, "paused")
            else:
                logger.error("workspace_requires_operator", extra={"workbench_id": row["id"]})
            await self._try_settle_billing(row)
        finally:
            await host.runtime.aclose()

    @staticmethod
    def _never_created(row):
        resource = row["resource"] or {}
        return (
            row["state"] == "retained"
            and bool(resource.get("allocation_pending"))
            and (not resource.get("volume_id"))
        )

    @staticmethod
    def _backup_due(row, interval_seconds: int) -> bool:
        if interval_seconds <= 0 or row.get("owner_deleted_at") or row.get("open_requested"):
            return False
        now = datetime.now(UTC)
        backup_until = row.get("backup_until")
        if backup_until:
            with suppress(TypeError, ValueError):
                if datetime.fromisoformat(backup_until) > now:
                    return False
        save_finished_at = row.get("save_finished_at")
        if not save_finished_at:
            return bool(row.get("unpublished_changes"))
        try:
            saved_at = datetime.fromisoformat(save_finished_at)
        except (TypeError, ValueError):
            return bool(row.get("unpublished_changes"))
        if (now - saved_at).total_seconds() < interval_seconds:
            return False
        if row.get("unpublished_changes"):
            return True
        last_activity_at = row.get("last_activity_at")
        if not last_activity_at:
            return False
        try:
            activity_at = datetime.fromisoformat(last_activity_at)
        except (TypeError, ValueError):
            return False
        return activity_at > saved_at

    async def _attempt_save(self, row):
        """One save with its retries: the status and error to record, and the commit."""
        for attempt in range(SAVE_ATTEMPTS):
            try:
                saved = await self.service.git.snapshot(row)
            except WorkerLost:
                # The disk holds the work, and it stays marked as unsaved.
                return "skipped", "workbench_save_compute_lost", None
            except Exception as exc:
                if access_failure(exc):
                    return "skipped", "workbench_save_no_access", None
                logger.warning(
                    "workspace_save_attempt_failed",
                    extra={"workbench_id": row["id"], "attempt": attempt + 1},
                )
                if attempt + 1 < SAVE_ATTEMPTS:
                    await asyncio.sleep(SAVE_RETRY_SECONDS)
                continue
            if saved["status"] == "saved":
                return "saved", None, saved.get("tip")
            if saved["status"] == "merging":
                return "merging", "workbench_save_merging", None
            if saved["status"] == "diverged":
                # Not retried: main moved without this Workspace. It stays
                # unsaved and is kept until main is brought in (sync).
                return "rejected", "workbench_backup_diverged", None
            return "rejected", "workbench_save_rejected", None
        return "failed", "workbench_save_failed", None

    async def _save_work(self, row, *, on_pause: bool = True):
        """Snapshot working files to the repository and record the outcome.

        On pause, external Agent workspaces always save to their own branch and
        other workspaces save when ``backup.on_pause`` is enabled. During
        periodic running backups, ``on_pause=False`` skips the pause-phase lease
        extension. A failed save never blocks pausing and leaves
        ``unpublished_changes`` set.
        """
        if is_host_export_row(row):
            # Edits already live on the Project Host VM's disk and are backed
            # up to ``main`` by the Host VM; cleanly unmount and revoke mount creds.
            if on_pause:
                agent_host = self.channel_factory(row)
                try:
                    async with asyncio.timeout(15):
                        await agent_host.connect()
                        await agent_host.control("host-export-unmount")
                except Exception:
                    logger.warning(
                        "host_export_unmount_skipped",
                        extra={"workbench_id": row["id"]},
                        exc_info=True,
                    )
                finally:
                    with suppress(Exception):
                        await agent_host.close()
                await self.revoke_host_export_agent(row)
            await run_blocking(self.repository.save_outcome, row, "saved", error=None, oid=None)
            if on_pause:
                await self.progress(row, "pausing")
            return
        if (
            on_pause
            and not row.get("agent_registration_id")
            and not get_repository_policy().backup.on_pause
        ):
            return
        try:
            async with asyncio.timeout(SAVE_BUDGET_SECONDS):
                status, error, oid = await self._attempt_save(row)
        except TimeoutError:
            status, error, oid = "failed", "workbench_save_timeout", None
        if status != "saved":
            logger.error(
                "workspace_save_incomplete",
                extra={"workbench_id": row["id"], "save_status": status, "save_error": error},
            )
        await run_blocking(self.repository.save_outcome, row, status, error=error, oid=oid)
        if on_pause:
            await self.progress(row, "pausing")  # The save may have used most of the lease.

    async def _maybe_backup_running(self, row):
        interval = get_repository_policy().backup.interval_seconds
        if not self._backup_due(row, interval):
            return
        claimed = await run_blocking(self.repository.backup_claim, row, interval)
        if claimed and claimed.get("acquired"):
            await self._save_work(claimed["workbench"], on_pause=False)

    async def pause(self, row):
        await self._save_work(row, on_pause=True)
        await self.channels.invalidate(row["id"])
        host = self.channel_factory(row)
        try:
            result = await host.runtime.pause_resource(host)
            host.resource["preservation"] = result.receipt(host.resource)
        except WorkspaceDiskLost:
            await self._seal_billing(row)
            await run_blocking(self.repository.disk_lost, row)
            await self._revoke_tunnel(row)
            logger.error("workbench_disk_lost", extra={"workbench_id": row["id"]})
            await self._try_settle_billing(row)
            return
        finally:
            await host.runtime.aclose()
        # Local durable outbox seal precedes the paused ACK; fast-path
        # settlement runs afterwards so PuppyPay outages never trap a workspace.
        await self._seal_billing(row)
        paused = await run_blocking(self.repository.transition, row, "paused", host.resource)
        await run_blocking(self.repository.progress, paused, "paused")
        await self._try_settle_billing(row)

    async def _pause_if_out_of_hours(self, row) -> bool:
        """Put a computer to sleep once its hours ran out and the grace passed.

        Its work is saved like any pause. It does not start again for an open,
        a Slack message or a schedule until hours are available: the next
        start's reservation is refused with ``workbench_hours_exhausted``.
        """
        exhausted = getattr(self.billing, "exhausted_past_grace", None)
        if not callable(exhausted) or not await exhausted(meter_id(row)):
            return False
        claimed = await run_blocking(self.repository.lifecycle_claim, row, suspend=True)
        if not claimed["acquired"]:
            return False
        owned = claimed["workbench"]
        logger.warning(
            "workbench_paused_out_of_hours",
            extra={"workbench_id": owned["id"], "project_id": owned["project_id"]},
        )
        await self.pause(owned)
        current = await run_blocking(self.repository.get, owned["id"])
        if current and current.get("state") == "paused":
            await run_blocking(
                self.repository.progress, current, "paused", "workbench_hours_exhausted", False
            )
        return True

    @staticmethod
    def _pause_expired(row):
        started = row.get("pausing_since")
        if not started:
            return False
        elapsed = (datetime.now(UTC) - datetime.fromisoformat(started)).total_seconds()
        return elapsed >= PAUSE_LIMIT_SECONDS

    async def _abandon_pause(self, row):
        """A pause that cannot finish ends: back to serving, or held for a check."""
        logger.error("workspace_pause_abandoned", extra={"workbench_id": row["id"]})
        host = self.channel_factory(row)
        try:
            await host.runtime.running_connection(host)
        except Exception:
            await run_blocking(self.repository.transition, row, "retained")
        else:
            running = await run_blocking(self.repository.transition, row, "running")
            await run_blocking(self.repository.progress, running, "ready")
        finally:
            await host.runtime.aclose()

    async def reap(self):
        for name in provider_queues(workspace_providers(self.providers(None).name)):
            try:
                await self._reap_provider(name)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("workbench_provider_maintenance_failed", extra={"provider": name})

    async def _reap_provider(self, name):
        for row in await run_blocking(self.repository.due, name, settings.AGENT_WORKER_POOL):
            if (
                row.get("open_requested")
                and row["state"] != "pausing"
                and not row.get("owner_deleted_at")
            ):
                continue
            owned = None
            try:
                await self.preflight(row, connected=True)
                if row.get("owner_deleted_at"):
                    # Deletion means deletion: no restore path exists for a
                    # deleted Project or user, so nothing is preserved.
                    if row["state"] in {"retained", "cleanup_pending"}:
                        claimed = await run_blocking(self.repository.reclaim_claim, row)
                        if claimed["acquired"]:
                            owned = claimed["workbench"]
                            await self.destroy(owned)
                    continue
                if row["state"] == "cleanup_pending":
                    # A claimed reclaim that failed: its work is saved, so it is retried.
                    claimed = await run_blocking(self.repository.reclaim_claim, row)
                    if claimed["acquired"]:
                        owned = claimed["workbench"]
                        await self.destroy(owned)
                    continue
                if row["state"] == "paused":
                    # Saved Agent work is on its branch; the machine can be rebuilt from it.
                    if row.get("agent_registration_id"):
                        claimed = await run_blocking(self.repository.retire, row)
                        if claimed["acquired"]:
                            owned = claimed["workbench"]
                            await self.destroy(owned)
                    continue
                if row["state"] == "running":
                    claimed = await run_blocking(self.repository.idle, row)
                    if claimed["acquired"]:
                        owned = claimed["workbench"]
                        await self.pause(owned)
                        continue
                    if await self._pause_if_out_of_hours(row):
                        continue
                    try:
                        await self.check(row)
                        await self.billing.resume_session(
                            meter_id(row), project_id=row["project_id"], actor_id=row["user_id"]
                        )
                        await self.billing.detach_session(meter_id(row))
                        host = self.channel_factory(row)
                        connection = await self.service.connection(row)
                        try:
                            await host.runtime.connect_task(host, host.resource, connection)
                            await host.runtime.renew(host)
                        finally:
                            await host.runtime.aclose()
                        await self._maybe_backup_running(row)
                    except Exception as exc:
                        # A settled meter cannot be renewed. Use the same fenced
                        # pause as revoked access or lost compute to keep the disk.
                        settled = isinstance(exc, WorkbenchBillingConflict) and exc.settled
                        if not (access_failure(exc) or isinstance(exc, WorkerLost) or settled):
                            raise
                        claimed = await run_blocking(
                            self.repository.lifecycle_claim, row, suspend=True
                        )
                        if claimed["acquired"]:
                            owned = claimed["workbench"]
                            await self.pause(owned)
                        else:
                            raise
                elif row["state"] in {"pausing", "allocating", "resuming", "retained"}:
                    # Pausing/starting may belong to another API/worker. Only an
                    # expired fenced claim may be taken over after a crash.
                    claimed = await run_blocking(self.repository.lifecycle_claim, row)
                    if claimed["acquired"]:
                        current = owned = claimed["workbench"]
                        if current["state"] == "pausing" and self._pause_expired(current):
                            await self._abandon_pause(current)
                        elif current["state"] == "pausing":
                            await self.pause(current)
                        else:
                            await self._preserve_failed_start(current)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                current = await run_blocking(self.repository.get, row["id"])
                if owned and current and current.get("operation_id") == owned["operation_id"]:
                    with suppress(Exception):
                        code, retryable = failure(exc)
                        await run_blocking(
                            self.repository.progress, current, "failed", code, retryable
                        )
                logger.exception("workbench_maintenance_retry", extra={"workbench_id": row["id"]})
