"""One durable run supervisor. Never launched from an HTTP response generator."""

import asyncio
import logging
import re
import time
from contextlib import suppress
from uuid import uuid4

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.infra.supabase.instrumentation import DatabaseTrace, database_stage, database_trace
from src.platform.agent.runtime.control.checkpoints import Checkpoints
from src.platform.agent.runtime.control.heartbeat import EndRun, ExecutionLease
from src.platform.agent.runtime.control.model_progress import ModelProgress
from src.platform.agent.runtime.control.models import TERMINAL
from src.platform.agent.runtime.control.ports import BindingCapability, RunStore
from src.platform.agent.runtime.control.publication import PublicationRejected
from src.platform.agent.runtime.control.recovery import Recovery
from src.platform.agent.runtime.control.shared_recovery import SharedRecovery
from src.platform.agent.runtime.control.tool_policy import (
    approval_expired,
    approval_reason,
)
from src.platform.agent.runtime.control.tool_results import (
    approval_denied,
    tool_denial,
    tool_error,
)
from src.platform.agent.runtime.dispatch import (
    INCAPABLE_CODES,
    MAX_DISPATCH_ATTEMPTS,
)
from src.platform.agent.runtime.execution.port import BoundToolPort, ExecutionPort
from src.platform.agent.runtime.loop.port import LoopPort, LoopProtocolError
from src.platform.managed_ai.contracts import InferenceFailed, ModelChunk
from src.platform.managed_ai.schemas import CompletionRequest
from src.platform.sandbox import (
    PROFILES,
    WorkspaceUnavailable,
    binding_profile,
    is_desktop_installed_for,
    platform_family,
    provisioning,
    supports_provisioning_layers,
)
from src.platform.workspace.desktop_access import check_desktop_entitled
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.execution.worker_port import WorkerLifecycle, WorkerLost
from src.platform.workspace.filesystem.port import FilesystemPort

logger = logging.getLogger(__name__)

_SPEAKER_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def model_prompt(run: dict) -> str:
    """Format the model-facing prompt for a Run.

    For project-shared team chats, prepend the sanitized speaker label so the
    model can distinguish teammates across turns without mutating the stored
    user-visible prompt text.
    """
    raw = run["prompt"]
    if run.get("session_visibility") != "project":
        return raw
    speaker = (
        _SPEAKER_CONTROL.sub(" ", run.get("sender_name") or "")
        .replace("[", "(")
        .replace("]", ")")
        .strip()[:64]
    )
    if not speaker:
        return raw
    return f"[{speaker}]\n{raw}"


class RunSupervisor:
    def __init__(
        self,
        repository: RunStore,
        admission,
        publication,
        inference,
        billing,
        *,
        loop: LoopPort,
        execution: ExecutionPort,
        filesystem: FilesystemPort,
        checkpoints=None,
        worker_factory,
        worker_lifecycle: WorkerLifecycle,
        bound_tools: BoundToolPort | None = None,
        workspace=None,
        shared_tasks=None,
        capability: BindingCapability | None = None,
    ):
        self.repo, self.admission, self.publication = repository, admission, publication
        self.capability = capability
        # How this supervision ended, for worker statistics: state and code.
        self.outcome = None
        self.inference, self.billing = inference, billing
        self.checkpoints = checkpoints or Checkpoints()
        if workspace is not None and shared_tasks is not None:
            raise ValueError("Shared tasks cannot use a Session resource owner")
        self.shared_tasks = shared_tasks
        self.loop, self.task_execution, self.filesystem = loop, execution, filesystem
        self.recovery = (
            SharedRecovery(execution, filesystem) if shared_tasks else Recovery(filesystem)
        )
        self.worker_factory, self.bound_tools = worker_factory, bound_tools
        self.worker_lifecycle = worker_lifecycle
        self.workspace = workspace
        self.lock = asyncio.Lock()
        self.worker = None
        # Agent time inside a person's shared workspace, metered per run.
        self.activity_meter = None
        self.models = {}
        self.model_progress = ModelProgress()
        self.durable = None
        self.value = None
        self.run = None
        self.finished = False
        self.lease = ExecutionLease(repository)
        self.context = None
        self.execution = None
        self.pending_text = ""
        self.pending_batch = None
        self.metrics = None
        self.started_at = None
        self.first_text_seconds = None
        # Seconds from claim to each startup step: where a slow first answer goes.
        self.startup: dict[str, float] = {}
        self.elapsed_seconds = None
        self.worker_started_at = None
        self.tool_started_at = {}

    async def write(self, kind, payload=None, **patch):
        async with self.lock:
            self.run = await run_blocking(self.repo.write, self.run, kind, payload, **patch)
        return self.run

    async def command(self, method, *args, **kwargs):
        async with self.lock:
            reply = await run_blocking(method, self.run, *args, **kwargs)
            self.run = reply["run"]
        status = reply.get("status", {})
        if code := status.get("code"):
            raise EndRun("stopped" if code == "stop_requested" else "failed", code)
        await self.check_billing(self.run["billing_run_id"])
        return reply

    async def conversation_manifest(self, supplied, reason):
        value = {
            **self.value,
            **self.loop.checkpoint(supplied),
            "reason": reason,
        }
        return value, await self.checkpoints.save(self.run, value)

    async def check(self):
        status = await self.lease.check(self.run)
        await self.check_billing(status["billing_run_id"])
        return self.context.grant

    async def check_billing(self, billing_run_id):
        if self.shared_tasks:
            await self.shared_tasks.check()
            if self.activity_meter:
                try:
                    await self.billing.check_session(self.activity_meter)
                except Exception as exc:
                    raise EndRun("failed", "runtime_credit_unavailable") from exc
            return
        if billing_run_id:
            try:
                await self.billing.check_session(billing_run_id)
            except Exception as exc:
                raise EndRun("failed", "runtime_credit_unavailable") from exc

    async def heartbeat(self):
        async def touch():
            if self.run["state"] not in TERMINAL:
                await self.check_billing(self.run["billing_run_id"])
            if self.worker:
                await self.worker.touch()

        await self.lease.run(lambda: self.run, touch)

    async def flush_text(self):
        async with self.lock:
            if not self.pending_text:
                return
            while self.pending_text:
                if self.pending_batch is None:
                    delta = self.pending_text[:16000]
                    snapshot = {
                        **self.run["snapshot"],
                        "text": (self.run["snapshot"].get("text", "") + delta)[-200000:],
                    }
                    self.pending_batch = (
                        str(uuid4()),
                        len(delta),
                        [
                            {
                                "kind": "text",
                                "payload": {"delta": delta},
                                "patch": {"snapshot": snapshot},
                            }
                        ],
                    )
                batch_id, length, events = self.pending_batch
                self.run = await run_blocking(
                    self.repo.append_events_batch,
                    self.run,
                    events,
                    batch_id=batch_id,
                )
                self.pending_text = self.pending_text[length:]
                self.pending_batch = None

    async def text_flush_loop(self):
        while True:
            await asyncio.sleep(1)
            await self.flush_text()

    async def watch_models(self):
        while True:
            self.model_progress.check()
            for identity, task in list(self.models.items()):
                if task.done():
                    del self.models[identity]
                    if not task.cancelled():
                        await task  # Transport/cleanup failures must reach the supervisor.
            await asyncio.sleep(1)

    async def save(self, value, reason, **patch):
        await self.flush_text()
        payload = {**value, "reason": reason}
        with database_stage("checkpoint"):
            manifest = await self.checkpoints.save(self.run, payload)
            if reason == "agent_settled":
                await self.command(self.repo.settle_model, checkpoint=manifest)
            else:
                await self.write("checkpoint", {"reason": reason}, checkpoint=manifest, **patch)
        self.value, self.durable = payload, manifest
        return manifest

    async def run_claim(self, run):
        if bool(run.get("workbench_id")) != (self.shared_tasks is not None):
            raise PermissionError("The shared runtime must be configured explicitly")
        if self.shared_tasks and run.get("billing_run_id"):
            raise PermissionError("Shared compute cannot be owned by a Run billing reservation")
        self.metrics = DatabaseTrace(run["id"])
        self.started_at = time.monotonic()
        with database_trace(self.metrics):
            try:
                await self._run_claim(run)
            finally:
                self.elapsed_seconds = time.monotonic() - self.started_at
                logger.info(
                    "cloud_agent_performance",
                    extra={
                        "agent_performance": {
                            **self.metrics.report(),
                            "elapsed_seconds": time.monotonic() - self.started_at,
                            "first_text_seconds": self.first_text_seconds,
                            "startup_seconds": self.startup,
                        }
                    },
                )

    async def _run_claim(self, run):
        self.run = run
        heartbeat = asyncio.create_task(self.heartbeat())
        operation = asyncio.create_task(self.execute())
        flusher = asyncio.create_task(self.text_flush_loop())
        models = asyncio.create_task(self.watch_models())
        outcome = None
        incapable = None
        try:
            done, _ = await asyncio.wait(
                {heartbeat, operation, flusher, models}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                await task
        except asyncio.CancelledError:
            if self.shared_tasks and self.worker:
                with suppress(Exception):
                    await asyncio.shield(self.worker.stop())
            raise
        except EndRun as exc:
            outcome = (exc.state, exc.code)
        except PublicationRejected:
            outcome = ("failed", "publication_rejected")
        except WorkspaceUnavailable as exc:
            if exc.code in INCAPABLE_CODES:
                # Configuration, not the task: another worker of the pool may serve it.
                incapable = exc.code
            else:
                logger.exception(
                    "cloud_agent_execution_failed", extra={"agent_dispatch": {"run_id": run["id"]}}
                )
                outcome = ("failed", exc.code)
        except Exception:
            logger.exception(
                "cloud_agent_execution_failed", extra={"agent_dispatch": {"run_id": run["id"]}}
            )
            outcome = ("failed", "execution_failed")
        finally:
            for task in (heartbeat, operation, flusher, models, *self.models.values()):
                if not task.done():
                    task.cancel()
            for task in (heartbeat, operation, flusher, models, *self.models.values()):
                with suppress(asyncio.CancelledError, Exception):
                    await task
        if incapable:
            outcome = await self.hand_back(run, incapable)
        if outcome:
            current = await run_blocking(self.repo.get, run["id"])
            if (
                not current
                or current["execution_id"] != run["execution_id"]
                or current["fence"] != run["fence"]
            ):
                if self.shared_tasks and self.worker:
                    with suppress(Exception):
                        await (
                            self.worker.stop()
                        )  # Only the captured old UID; no successor/VM cleanup.
                    if self.activity_meter:
                        # The successor reattaches to the same meter.
                        await self.billing.detach_session(self.activity_meter)
                elif self.run["billing_run_id"]:
                    await self.billing.detach_session(self.run["billing_run_id"])
                return
            self.run = current
            tools = await run_blocking(self.repo.tools, run["id"])
            if any(t["state"] == "executing" for t in tools) or (
                self.run["state"] == "publishing" and outcome[1] != "publication_rejected"
            ):
                outcome = ("outcome_unknown", outcome[1])
            if (self.run["publication"] or {}).get("status") in {"committed", "no_changes"}:
                outcome = ("succeeded", "publication_reconciled")
            elif (self.run["publication"] or {}).get("status") in {"conflict", "rejected"}:
                outcome = ("conflict", "publication_reconciled")
            elif (self.run["publication"] or {}).get("status") == "failed":
                outcome = ("failed", "publication_reconciled")
            if incapable:
                # This worker cannot operate the Run's compute: record what
                # exists for a capable worker instead of touching the provider.
                retained = await self.holds_resources()
            else:
                retained = not await self.preserve_resources()
            await self.finish(outcome[0], outcome[1], retain_resource=retained)

    async def hand_back(self, run, code):
        """Release a Run this worker cannot serve; returns an outcome once exhausted.

        Release is lease expiry without the wait: the successor's takeover rules
        apply and this worker never claims the Run again. An active Run fails
        as no_capable_worker on the MAX_DISPATCH_ATTEMPTS-th incapable worker;
        terminal cleanup is never abandoned.
        """
        if self.shared_tasks and self.worker:
            with suppress(Exception):
                await self.worker.stop()
        current = await run_blocking(self.repo.get, run["id"])
        if (
            not current
            or current["execution_id"] != run["execution_id"]
            or current["fence"] != run["fence"]
        ):
            return None
        attempts = current.get("dispatch_attempts", 0) + 1
        details = {"run_id": run["id"], "code": code, "dispatch_attempts": attempts}
        if attempts >= MAX_DISPATCH_ATTEMPTS and current["state"] not in TERMINAL:
            logger.error("cloud_agent_no_capable_worker", extra={"agent_dispatch": details})
            return ("failed", "no_capable_worker")
        (logger.error if attempts >= MAX_DISPATCH_ATTEMPTS else logger.warning)(
            "cloud_agent_run_released", extra={"agent_dispatch": details}
        )
        await run_blocking(self.repo.release_execution, current, reason="worker_incapable")
        self.outcome = {"state": "released", "code": code}
        return None

    async def holds_resources(self):
        """Whether compute is recorded for this Run, without provider I/O."""
        if self.shared_tasks:
            return bool(await run_blocking(self.shared_tasks.repository.active, self.run))
        executions = await run_blocking(self.repo.executions, self.run["id"])
        return any(execution["resource"] for execution in executions)

    async def require_capability(self):
        """Prove this worker can operate the Run's persisted compute before acting.

        An unbound Run is always servable: this worker allocates it with its
        own configuration. Raises WorkspaceUnavailable otherwise.
        """
        if self.capability is None:
            return
        if self.shared_tasks:
            row = await self.shared_tasks.workbench(self.run)
            if row["state"] != "retired" and row.get("binding"):
                # The workspace lifecycle operates only the deployment default.
                await self.capability(row["binding"], row.get("resource"), workspace_only=True)
            return
        row = await run_blocking(self.repo.workspace, self.run["session_id"])
        if row and row.get("binding"):
            await self.capability(row["binding"], row.get("resource"))

    async def preserve_resources(self):
        """Quiesce before copying. Storage outages transfer cleanup to the run
        owner, so the generic ephemeral-session reaper cannot erase its only
        surviving files. Confirmed checkpoints remain valid if a provider died.
        """
        if self.shared_tasks:
            try:
                await self.shared_tasks.close(self.run, self.worker)
                return True  # Files stay in the independently owned workbench.
            except Exception:
                logger.exception(
                    "cloud_agent_task_cleanup_retained", extra={"run_id": self.run["id"]}
                )
                return False
        if self.value is None and self.run["checkpoint"]:
            self.value = await self.checkpoints.load(self.run, self.run["checkpoint"])
        saved = True
        for execution in await run_blocking(self.repo.executions, self.run["id"]):
            resource = execution["resource"]
            if not resource:
                continue
            worker = (
                self.worker
                if (
                    self.worker
                    and self.worker.execution_id == resource["session_id"]
                    and not self.worker.resource.get("allocation_pending")
                )
                else None
            )
            try:
                if self.value is None:
                    raise ValueError("Missing initial recovery checkpoint")
                worker = worker or await self.worker_lifecycle.attach(
                    resource, self.run["project_id"]
                )
                if self.value.get("reason") != "settled":
                    await self.task_execution.quiesce(worker)
                    workspace = self.value["workspace"]
                    # Recover a commit created before the manifest ACK was lost.
                    # Damaged metadata must not prevent preservation of the files.
                    with suppress(Exception):
                        actual = await self.filesystem.inspect(worker, workspace)
                        workspace = {
                            **workspace,
                            **actual,
                            "changed": actual["tip"] != workspace["base_oid"],
                        }
                    recovery = await self.filesystem.snapshot(worker)
                    await self.save(
                        {**self.value, "workspace": workspace, "recovery": recovery}, "interrupted"
                    )
            except WorkerLost:
                await self.write("recovery", {"code": "unconfirmed_workspace_lost"})
            except Exception:
                saved = False
                if worker:
                    await worker.retain()
                logger.exception(
                    "cloud_agent_recovery_material_retained", extra={"run_id": self.run["id"]}
                )
        return saved

    async def execute(self):
        await self.require_capability()
        if self.run["state"] in TERMINAL:
            saved = await self.preserve_resources()
            await self.finish(
                self.run["state"],
                self.run["snapshot"].get("code", "interrupted"),
                retain_resource=not saved,
            )
            return
        self.execution = self.run.get("_execution") or await run_blocking(
            self.repo.load_execution, self.run["id"]
        )
        self.context = self.admission.evaluate(
            self.execution["context"], self.run["user_id"], self.run["project_id"]
        )
        grant = self.context.grant
        if self.run["publication"] and self.run["publication"].get("status") in {
            "committed",
            "no_changes",
        }:
            await self.finish("succeeded", "publication_reconciled")
            return
        publication_status = (self.run["publication"] or {}).get("status")
        if publication_status in {"conflict", "rejected", "failed"}:
            await self.finish(
                "failed" if publication_status == "failed" else "conflict", "publication_reconciled"
            )
            return
        tools = self.execution["tools"]
        if any(tool["state"] == "executing" for tool in tools):
            raise EndRun("outcome_unknown", "tool_outcome_unknown")
        if self.run["state"] == "publishing":
            saved = await self.checkpoints.load(self.run, self.run["checkpoint"])
            ready = (
                self.recovery.publication_ready(saved, self.run)
                if self.shared_tasks
                else saved.get("reason") == "settled" and bool(saved.get("recovery"))
            )
            if not ready:
                raise EndRun("outcome_unknown", "publication_outcome_unknown")
            # A durable, quiesced candidate can be reconciled by the original
            # operation key. Never rerun the model or invent a new commit.

        # Shared takeover closes old tasks, never their computer or live files.
        if self.shared_tasks:
            await self.shared_tasks.close(self.run, predecessors_only=True)
        for execution in [] if self.shared_tasks else self.execution["executions"]:
            if execution["id"] != self.run["execution_id"] and execution["resource"]:
                # With no executing tool, the last checkpoint/receipt is the
                # complete acknowledged state. Quiesce the old process before
                # cleanup; a late file mutation cannot join the new execution.
                await self.worker_lifecycle.cleanup(execution["resource"])
                await run_blocking(self.repo.cleaned, execution["id"])
        resume = bool(self.run["checkpoint"])
        if resume:
            self.value = await self.checkpoints.load(self.run, self.run["checkpoint"])
            # A completed receipt may have committed just before the current
            # manifest update. Its provider reference includes resulting files.
            present = self.loop.completed_tools(self.value)
            for tool in tools:
                if tool["state"] == "completed" and tool["call_id"] not in present:
                    self.value = await self.checkpoints.load(self.run, tool["result"]["checkpoint"])
            if self.value["reason"] == "settled":
                self.value["agent_settled"] = True
            if self.value["reason"] == "model_failed":
                raise EndRun("failed", "model_failed")
            # A model stream can die after partial UI text but before its Pi
            # message is acknowledged. Rebuild this run's visible text from
            # durable entries before continuing, avoiding duplicated prefixes.
            confirmed = self.loop.confirmed_text(self.value)
            await self.write(
                "text_reset",
                {"text": confirmed},
                snapshot={**self.run["snapshot"], "text": confirmed},
            )
        else:
            with database_stage("workspace_prepare"):
                self.value = {
                    **self.loop.initial_state(),
                    **await run_blocking(self.publication.capture, self.run, grant),
                }
            previous = self.execution["previous"]
            if previous and previous["checkpoint"]:
                shared_session_cross_member = (
                    self.shared_tasks is not None
                    and (self.execution.get("run") or {}).get("session_visibility") == "project"
                    and previous.get("user_id") != self.run["user_id"]
                )
                if (
                    previous["state"] not in {"succeeded", "stopped", "failed"}
                    or (
                        not self.shared_tasks
                        and (previous["publication"] or {}).get("status")
                        not in {"committed", "no_changes"}
                    )
                    or (
                        self.shared_tasks
                        and not shared_session_cross_member
                        and previous.get("workbench_id") != self.run["workbench_id"]
                    )
                ):
                    raise EndRun("failed", "previous_run_requires_resolution")
                old = await self.checkpoints.load(previous, previous["checkpoint"])
                if self.shared_tasks and (
                    old.get("recovery") is not None
                    or (
                        not shared_session_cross_member
                        and (old.get("workbench") or {}).get("id", self.run["workbench_id"])
                        != self.run["workbench_id"]
                    )
                ):
                    raise EndRun("failed", "previous_workbench_binding_mismatch")
                self.value.update(self.loop.continue_session(old))
                self.value["recovery"] = None if self.shared_tasks else old.get("recovery")
            self.value.update(self.loop.begin_run(self.value))
            self.durable = await self.checkpoints.save(self.run, self.value)
        self.mark("prepared")
        if self.shared_tasks:
            await self.check()  # Recheck the Run fence/revision before resource-owner admission.
            try:
                self.worker, self.value = await self.shared_tasks.acquire(self.run, self.value)
            except WorkspaceUnavailable as exc:
                # The computer was not started because its hours ran out; say so
                # (chat apps answer "no hours left") instead of a generic failure.
                if exc.code == "workbench_hours_exhausted":
                    raise EndRun("failed", "runtime_credit_unavailable") from exc
                raise
            self.mark("workspace_acquired")
            self.durable = await self.checkpoints.save(self.run, self.value)
            billing_id = None  # The lifecycle owner reserved/checks the one shared meter.
            self.activity_meter = await self.start_activity_meter()
        else:
            billing_id = await self.start_legacy_billing()
            self.worker = (
                await self.workspace.worker(self.run, self.worker_factory)
                if self.workspace
                else self.worker_factory(self.run["execution_id"], self.run["project_id"])
            )
            self.filesystem.bind_recovery(self.worker, self.value.get("recovery"))

        async def git_exchange(frame):
            # Git reads check current Project authority in their own SQL read;
            # receive-pack additionally checks the Run fence through its lease.
            # Long transfers remain cancellable by the periodic execution lease.
            current_grant = self.context.grant
            stage = (
                "git_receive_http"
                if "git-receive-pack" in frame.get("path", "")
                else "git_fetch_http"
            )
            with database_stage(stage):
                return await self.publication.exchange(self.run, self.value, current_grant, frame)

        self.worker.git_handler = git_exchange
        # Provider identity intent is durable before allocation (Docker's name is
        # deterministic; E2B also carries the execution identity in metadata).
        await self.command(
            self.repo.start_execution,
            checkpoint=self.durable or self.run["checkpoint"],
            billing=billing_id,
            resource=self.worker.resource,
        )
        with database_stage("sandbox_acquire"):
            if self.shared_tasks:
                resource = self.worker.resource
            else:
                resource = (
                    await self.workspace.acquire(self.run, self.value, self.worker)
                    if self.workspace
                    else await self.worker.create()
                )
        await self.write("resource", {}, resource=resource)
        definitions = (
            await run_blocking(self.bound_tools.definitions, self.run) if self.bound_tools else []
        )
        self.worker_started_at = time.monotonic()
        enriched_run = (self.execution or {}).get("run") or {}
        prompt_run = {
            **self.run,
            **{
                key: enriched_run[key]
                for key in ("session_visibility", "sender_name")
                if enriched_run.get(key) is not None
            },
        }
        desktop_enabled, computer_use = await self._resolve_computer_use_config()
        config = {
            **self.run["policy"],
            **self.loop.checkpoint(self.value),
            "workspace": self.value["workspace"],
            "resume_workspace": resume and bool(self.value.get("recovery")),
            "prompt": model_prompt(prompt_run),
            "finalize_only": self.value.get("agent_settled", False),
            "resume": resume and self.value["reason"] != "prepared",
            "tools": definitions,
            "receipts": tools,
            "desktop_enabled": desktop_enabled,
            **({"computer_use": computer_use} if computer_use is not None else {}),
        }
        self.value["recovery"] = await self.filesystem.prepare(
            self.worker, self.value["workspace"], resume=config["resume_workspace"]
        )
        self.mark("files_ready")
        await self.loop.start(self.worker, config)
        self.mark("agent_started")
        await self.consume()
        await self.publish(self.context.grant)

    async def _resolve_computer_use_config(self) -> tuple[bool, dict | None]:
        """Resolve ``(desktop_enabled, computer_use)`` for one Agent run (Moment 4)."""
        desktop_enabled, _ = await check_desktop_entitled(
            user_id=self.run["user_id"],
            org_id=getattr(self.context.grant, "org_id", None),
        )
        worker_resource = (
            getattr(self.worker, "resource", None) if self.worker is not None else None
        )
        if self.worker is not None and provisioning.is_layered_resource(worker_resource):
            runtime = getattr(self.worker, "runtime", None)
            row = getattr(self.shared_tasks, "row", None) or {}
            binding = row.get("binding") if isinstance(row, dict) else None
            family = getattr(
                getattr(self.worker, "guest_platform", None), "family", None
            ) or platform_family(binding, worker_resource)
            profile = (
                binding_profile(binding)
                if isinstance(row, dict) and binding
                else PROFILES["desktop"]
            )
            plan_payload = provisioning.plan(
                profile,
                entitled=lambda key: desktop_enabled if key == "desktop" else True,
                platform=family,
            )
            receipts: dict = {}
            if supports_provisioning_layers(
                runtime,
                binding=binding,
                resource=worker_resource,
            ):
                try:
                    receipts = await provisioning.sync(self.worker, runtime, plan_payload)
                except Exception:
                    logger.debug(
                        "runner_layered_provisioning_probe_failed",
                        extra={"run_id": self.run.get("id")},
                    )
            computer_use = provisioning.computer_use_state(plan_payload, receipts, platform=family)
            desktop_enabled = provisioning.desktop_enabled_compat(computer_use)
            if (
                computer_use["state"] == "preparing"
                and computer_use.get("reason") != "installing"
                and (bg_ids := provisioning.background_layer_ids(plan_payload, platform=family))
                and isinstance(row, dict)
                and row.get("binding")
                and row.get("resource")
            ):
                provisioning.schedule_background(row, WorkbenchChannel, plan_payload, ids=bg_ids)
            return desktop_enabled, computer_use
        if desktop_enabled and self.worker is not None:
            runtime = getattr(self.worker, "runtime", None)
            row = getattr(self.shared_tasks, "row", None) or {}
            binding = row.get("binding") if isinstance(row, dict) else None
            try:
                installed = await is_desktop_installed_for(
                    runtime,
                    self.worker,
                    binding=binding,
                    resource=worker_resource,
                )
            except Exception:
                desktop_enabled = False
            else:
                if installed is not None:
                    desktop_enabled = installed
        return desktop_enabled, None

    async def start_activity_meter(self):
        """Meter this run's agent time inside a person's workspace.

        The workspace's own compute epoch is the platform's cost of keeping it
        open for a person; an agent chat working in it spends the
        organization's agent hours, measured from here to the run's end.
        """
        try:
            return await self.billing.ensure_session(
                audit_context={
                    "source": "chat_agent",
                    "run_id": "cloud-agent-activity:" + self.run["id"],
                    "project_id": self.run["project_id"],
                    "user_id": self.run["user_id"],
                    "org_id": self.context.grant.org_id,
                    "maximum_runtime_units": settings.RUNTIME_AGENT_MAX_UNITS,
                }
            )
        except Exception as exc:
            raise EndRun("failed", "runtime_credit_unavailable") from exc

    async def start_legacy_billing(self):
        if self.run["billing_run_id"]:
            return await self.billing.resume_session(
                self.run["billing_run_id"],
                project_id=self.run["project_id"],
                actor_id=self.run["user_id"],
            )
        return await self.billing.start_session(
            audit_context={
                "source": "chat_agent",
                "run_id": "cloud-agent:" + self.run["id"],
                "project_id": self.run["project_id"],
                "user_id": self.run["user_id"],
                "maximum_runtime_units": settings.RUNTIME_AGENT_MAX_UNITS,
            }
        )

    def mark(self, step: str) -> None:
        if self.started_at is not None:
            self.startup[step] = round(time.monotonic() - self.started_at, 3)

    async def consume(self):
        while True:
            try:
                frame = await self.loop.receive(self.worker)
            except LoopProtocolError as exc:
                raise EndRun("failed", exc.code) from exc
            kind = frame.get("type")
            if "first_event" not in self.startup:
                self.mark("first_event")
            if kind in {
                "checkpoint",
                "tool_start",
                "bound_tool",
                "finished",
                "failed",
                "disconnected",
            }:
                self.model_progress.acknowledged()
            if kind != "text":
                await self.flush_text()
            if kind == "text":
                if self.first_text_seconds is None:
                    self.first_text_seconds = time.monotonic() - self.started_at
                self.pending_text += str(frame["delta"])
                if len(self.pending_text.encode()) >= 32768:
                    await self.flush_text()
            elif kind == "checkpoint":
                supplied = frame["checkpoint"]
                value = self.loop.checkpoint(supplied)
                reason = "agent_settled" if frame["reason"] == "settled" else frame["reason"]
                if reason == "agent_settled":
                    value["agent_settled"] = True
                await self.save({**self.value, **value}, reason)
                await self.loop.send(self.worker, {"type": "reply", "id": frame["id"]})
            elif kind == "tool_start":
                await self.tool_start(frame)
            elif kind == "tool_end":
                await self.tool_end(frame)
            elif kind == "bound_tool":
                await self.bound_tool(frame)
            elif kind == "model_request":
                self.model_progress.started(frame["id"])
                self.models[frame["id"]] = asyncio.create_task(self.model(frame))
            elif kind == "model_cancel":
                if task := self.models.get(frame["id"]):
                    task.cancel()
            elif kind == "finished":
                if frame.get("stopped"):
                    raise EndRun("stopped", "stop_requested")
                if frame.get("error"):
                    raise getattr(self, "model_rejection", EndRun("failed", "model_failed"))
                self.finished = True
                with database_stage("sandbox_capture_commit"):
                    self.value = await self.recovery.finalize(self.worker, self.value, self.run)
                await self.save(self.value, "settled", state="publishing")
                return
            elif kind in {"failed", "disconnected"}:
                raise EndRun("failed", "worker_disconnected")
            elif kind == "ready":
                if self.worker_started_at is not None:
                    self.metrics.duration(
                        "sandbox_restore_and_start", time.monotonic() - self.worker_started_at
                    )
                    self.worker_started_at = None
            else:
                raise ValueError("Unknown worker frame")

    async def model(self, frame):
        with database_stage("model_stream"):
            await self._model(frame)

    async def _model(self, frame):
        request_id = frame["id"]
        inference = None
        error = None
        try:
            if not settings.MANAGED_AI_ENABLED:
                raise PermissionError("Managed Agent inference is disabled")
            body = CompletionRequest.model_validate(frame["request"])
            count = self.run["snapshot"].get("model_calls", 0) + 1
            if (
                count > settings.CLOUD_AGENT_MAX_MODEL_CALLS
                or body.model != self.run["policy"]["model"]
                or body.max_tokens > self.run["policy"]["max_tokens"]
            ):
                raise PermissionError("Model request exceeds run policy")
            value, manifest = await self.conversation_manifest(frame["checkpoint"], "before_model")
            await self.command(
                self.repo.begin_model,
                request=request_id,
                checkpoint=manifest,
                limit=settings.CLOUD_AGENT_MAX_MODEL_CALLS,
            )
            self.value, self.durable = value, manifest
            inference = await self.inference.completion(
                self.run["user_id"], "cloud-agent:" + request_id, body
            )
            async for event in inference.events:
                if isinstance(event, ModelChunk):
                    await self.loop.send(
                        self.worker, {"type": "model_chunk", "id": request_id, "frame": event.frame}
                    )
                elif isinstance(event, InferenceFailed):
                    error = event.code
        except EndRun as exc:
            self.model_rejection = exc
            error = exc.code
        except Exception as exc:
            if refusal := _ai_refusal(exc):
                # Not a fault: the Run ends saying why, and asking again will not help.
                self.model_rejection = EndRun("failed", refusal)
                error = refusal
            else:
                logger.exception("cloud_agent_model_failed", extra={"run_id": self.run["id"]})
                error = "model_request_failed"
        finally:
            try:
                if inference:
                    async with asyncio.timeout(10):
                        await inference.aclose()
            finally:
                await self.loop.send(
                    self.worker, {"type": "model_end", "id": request_id, "error": error}
                )
                self.model_progress.delivered(request_id)

    async def tool_start(self, frame):
        name = frame["name"]
        denial = tool_denial(name, self.run["policy"]["readonly"])
        if denial is None and frame.get("error_result") is not None:
            message = "\n".join(
                str(part.get("text", ""))
                for part in frame["error_result"].get("content", [])
                if part.get("type") == "text"
            )[:10000]
            denial = tool_error(
                "tool_invalid_input", message or "The SDK could not execute this tool call."
            )
        # Sandbox OS/provider policy enforces process, filesystem and network
        # boundaries. Do not inspect arbitrary shell text with the shared SSH
        # endpoint's regex blacklist (even /dev/null used to kill a whole Run).
        # Approval and mutation recovery are separate: ordinary sandbox writes
        # execute automatically and still receive durable receipts/snapshots.
        approval_required = (
            denial is None
            and approval_reason(
                name,
                frame["input"],
                platform=getattr(self.worker, "guest_platform", None),
            )
            is not None
        )
        value, manifest = await self.conversation_manifest(frame["checkpoint"], "before_tool")
        reply = await self.command(
            self.repo.begin_tool, frame, checkpoint=manifest, approval_required=approval_required
        )
        receipt = reply["tool"]
        if receipt["state"] == "completed":
            await self.loop.send(
                self.worker,
                {"type": "reply", "id": frame["id"], "result": self.loop.receipt_result(receipt)},
            )
            return
        self.value, self.durable = value, manifest
        if denial is not None:
            await self.command(
                self.repo.complete_tool,
                frame,
                result=self.loop.receipt_payload(denial, manifest),
                checkpoint=manifest,
            )
            await self.loop.send(
                self.worker, {"type": "reply", "id": frame["id"], "result": denial}
            )
            return
        while receipt["state"] == "waiting":
            if approval_expired(receipt):
                raise EndRun("stopped", "approval_expired")
            await asyncio.sleep(1)
            reply = await self.command(
                self.repo.begin_tool,
                frame,
                checkpoint=manifest,
                approval_required=approval_required,
            )
            receipt = reply["tool"]
        if receipt["state"] == "rejected":
            # The rejected receipt and original input are already durable.
            # Preserve its decision identity rather than pretending it executed.
            await self.command(self.repo.continue_after_rejection, frame)
            await self.loop.send(
                self.worker, {"type": "reply", "id": frame["id"], "result": approval_denied()}
            )
            return
        await self.loop.send(
            self.worker,
            {"type": "reply", "id": frame["id"], "allow": receipt["state"] != "rejected"},
        )
        self.tool_started_at[frame["call_id"]] = time.monotonic()

    async def tool_end(self, frame):
        started = self.tool_started_at.pop(frame["call_id"], None)
        if started is not None and self.metrics:
            self.metrics.duration("sandbox_tools", time.monotonic() - started)
        value = await self.recovery.after_tool(self.worker, self.value, frame)
        manifest = await self.checkpoints.save(self.run, value)
        await self.command(
            self.repo.complete_tool,
            frame,
            result=self.loop.receipt_payload(frame["result"], manifest),
            checkpoint=manifest,
        )
        self.value, self.durable = value, manifest
        await self.loop.send(self.worker, {"type": "reply", "id": frame["id"]})

    async def bound_tool(self, frame):
        value, manifest = await self.conversation_manifest(frame["checkpoint"], "before_tool")
        receipt = (
            await self.command(
                self.repo.begin_tool, frame, checkpoint=manifest, approval_required=False
            )
        )["tool"]
        if receipt["state"] == "completed":
            result = self.loop.receipt_result(receipt)
        else:
            self.value, self.durable = value, manifest
            try:
                if self.bound_tools is None:
                    raise PermissionError("No configured tools")
                result = await self.bound_tools.execute(self.run, frame["name"], frame["input"])
            except (EndRun, WorkerLost):
                raise
            except PermissionError:
                result = tool_error(
                    "tool_permission_denied",
                    "This tool is not authorized for this run. Continue with the available tools.",
                )
            except ValueError:
                result = tool_error(
                    "tool_invalid_input", "The tool input is invalid. Correct it before retrying."
                )
            except Exception:
                logger.exception("cloud_agent_tool_failed", extra={"run_id": self.run["id"]})
                result = tool_error(
                    "tool_execution_failed",
                    "The tool could not return a result. Continue with another approach "
                    "or retry if the failure is temporary.",
                )
            await self.command(
                self.repo.complete_tool,
                frame,
                result=self.loop.receipt_payload(result, manifest),
                checkpoint=manifest,
            )
        await self.loop.send(self.worker, {"type": "reply", "id": frame["id"], "result": result})

    async def publish(self, grant):
        try:
            with database_stage("publication"):
                result = await self.publication.publish(self.run, self.value, grant, self.worker)
            await self.write("publication", result, publication=result)
        except PublicationRejected:
            raise
        except Exception as exc:
            # The task and local candidate already completed. A missing push
            # receipt is not evidence that the Agent's work must run again.
            logger.exception(
                "cloud_agent_publication_unconfirmed", extra={"run_id": self.run["id"]}
            )
            raise EndRun("outcome_unknown", "publication_outcome_unknown") from exc
        await self.finish(
            "succeeded" if result["status"] in {"committed", "no_changes"} else "conflict",
            "completed",
        )

    async def finish(self, state, code, *, retain_resource=False):
        await self.flush_text()
        # Cleanup happens before terminal ACK and is retried by takeover on a
        # crash. Provider deletion is safe only once recovery data is durable.
        if not self.finished:
            await self.write("heartbeat")
        workspace_released = False
        if self.shared_tasks and not retain_resource:
            try:
                await self.shared_tasks.close(self.run, self.worker)
                workspace_released = True
            except Exception:
                retain_resource = True
                logger.exception(
                    "cloud_agent_task_cleanup_retained", extra={"run_id": self.run["id"]}
                )
        completed_execution = self.finished and not retain_resource and self.worker is not None
        if self.workspace and self.workspace.row and self.worker:
            with database_stage("sandbox_release"):
                if state == "succeeded" and not retain_resource:
                    await self.workspace.pause(self.run, self.worker)
                else:
                    await self.workspace.dispose(self.run, self.worker, retain=retain_resource)
            workspace_released = not retain_resource
        if not retain_resource and not workspace_released:
            executions = (
                [
                    {
                        "id": self.run["execution_id"],
                        "fence": self.run["fence"],
                        "resource": self.worker.resource,
                    }
                ]
                if completed_execution
                else await run_blocking(self.repo.executions, self.run["id"])
            )
            for execution in executions:
                if execution["fence"] > self.run["fence"]:
                    continue
                if execution["resource"]:
                    with database_stage("sandbox_cleanup"):
                        if (
                            self.worker
                            and execution["resource"]["session_id"] == self.worker.execution_id
                        ):
                            await self.worker.stop()
                        else:
                            await self.worker_lifecycle.cleanup(execution["resource"])
                if not completed_execution:
                    await run_blocking(self.repo.cleaned, execution["id"])
        billing_ids_to_finish: list[str] = []
        if self.run["billing_run_id"] and not retain_resource:
            billing_ids_to_finish.append(self.run["billing_run_id"])
        if self.activity_meter:
            # The run is over whatever happens to its workspace.
            billing_ids_to_finish.append(self.activity_meter)
        seal = getattr(self.billing, "seal_session", None)
        if callable(seal):
            for meter in billing_ids_to_finish:
                try:
                    await seal(meter)
                except Exception:
                    logger.warning(
                        "agent_billing_seal_failed",
                        extra={"run_id": self.run["id"], "billing_run_id": meter},
                        exc_info=True,
                    )
        if self.workspace and self.workspace.row is None and not retain_resource:
            await run_blocking(self.repo.workspace_recovered, self.run)
        snapshot = {**self.run["snapshot"], "code": code, "resource_retained": retain_resource}
        async with self.lock:
            self.run = await run_blocking(
                self.repo.complete_run,
                self.run,
                state=state,
                code=code,
                snapshot=snapshot,
                cleaned=bool(completed_execution or workspace_released),
            )
        for meter in billing_ids_to_finish:
            try:
                async with asyncio.timeout(5.0):
                    await self.billing.finish_session(meter)
            except Exception:
                logger.warning(
                    "agent_billing_settlement_deferred",
                    extra={"run_id": self.run["id"], "billing_run_id": meter},
                    exc_info=True,
                )
        self.outcome = {"state": state, "code": code}


#: Managed inference refusals a Run ends with by name (Desktop and chat apps word them).
_AI_REFUSALS = frozenset({"ai_balance_insufficient"})


def _ai_refusal(exc: Exception) -> str | None:
    """The billing gateway's ``ai_*`` refusal behind a failed model call, if it is one."""
    payload = getattr(exc, "payload", None)
    error = payload.get("error") if isinstance(payload, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    return code if getattr(exc, "status_code", None) == 402 and code in _AI_REFUSALS else None
