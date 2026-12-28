"""WorkspaceScreen session admission, entitlement, transport negotiation, and stream dispatch."""

from __future__ import annotations

import asyncio
import logging
import sys
import time
from contextlib import suppress

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.sandbox import (
    PERSONAL_AGENT_PROFILE,
    PROFILES,
    binding_capabilities,
    binding_profile,
    bound_provider,
    ensure_desktop_installed_for,
    platform_family,
    provisioning,
    resolve_features,
    row_capabilities,
)
from src.shared_types.grants import ProjectAction

from ..errors import BILLING_REFUSALS, WorkspaceError
from ..execution.worker_port import WorkerLost
from .ice import resolve_region, resolve_screen_relays
from .tickets import SIGNAL_SUBPROTOCOL, SUBPROTOCOL, TICKET_PREFIX, ScreenTickets
from .vnc_bridge import bridge_vnc
from .webrtc_signaling import bridge_signal

logger = logging.getLogger(__name__)

# Bounded server-side wake wait inside POST /workbench/screen/session so
# paused/cold Personal Agent VMs can come up on first click while staying
# safely below the desktop client's 15s HTTP request timeout.
SCREEN_WAKE_WAIT_SECONDS = 9.0
SCREEN_WAKE_POLL_SECONDS = 0.4
_DESKTOP_INSTALL_TASKS: dict[str, asyncio.Task[bool]] = {}


def _is_single_host_row(row: dict | None) -> bool:
    return bool(
        isinstance(row, dict)
        and row.get("is_default")
        and not row.get("agent_registration_id")
        and binding_capabilities(row.get("binding"), row.get("resource")).topology == "single_host"
    )


def _runtime_provider(name: str | None):
    pkg = sys.modules.get("src.platform.workspace.screen")
    if pkg is not None and hasattr(pkg, "runtime_provider"):
        return pkg.runtime_provider(name)
    from src.platform.sandbox import runtime_provider

    return runtime_provider(name)


def _screen_feature(row: dict, *, entitled=None) -> dict:
    pkg = sys.modules.get("src.platform.workspace.screen")
    if pkg is not None and hasattr(pkg, "screen_feature"):
        fn = pkg.screen_feature
        return fn(row) if entitled is None else fn(row, entitled=entitled)
    return screen_feature(row, entitled=entitled)


def screen_feature(row: dict, *, entitled=None) -> dict:
    """The resolved ``screen_stream`` Feature of a workspace row."""
    resolved = resolve_features(
        binding_profile(row.get("binding")),
        row.get("sandbox_settings"),
        entitled=entitled,
    )
    return next(item for item in resolved if item["id"] == "screen_stream")


class WorkspaceScreen:
    def __init__(
        self,
        service,
        tickets: ScreenTickets | None = None,
        *,
        wake_wait_seconds: float = SCREEN_WAKE_WAIT_SECONDS,
        wake_poll_seconds: float = SCREEN_WAKE_POLL_SECONDS,
    ):
        self.service = service
        self.tickets = tickets or ScreenTickets()
        self.wake_wait_seconds = wake_wait_seconds
        self.wake_poll_seconds = wake_poll_seconds

    async def _lookup_personal_agent(
        self, user: str, project: str, *, host_row: dict | None = None
    ) -> dict | None:
        if host_row is not None and row_capabilities(host_row).topology == "single_host":
            if host_row.get("state") != "retired" and host_row.get("binding"):
                return host_row
            return None
        repo = getattr(self.service, "repository", None)
        repo_get = getattr(repo, "personal_agent_get", None)
        if callable(repo_get):
            return await run_blocking(repo_get, user, project)
        status_fn = getattr(self.service, "personal_agent_status", None)
        if callable(status_fn):
            return await run_blocking(status_fn, user, project)
        return None

    @staticmethod
    def _validate_personal_agent_row(row: dict | None, user: str, project: str) -> dict:
        if _is_single_host_row(row):
            if row.get("project_id") != project:
                raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
            return row
        if row is None or (row.get("is_default") and not row.get("agent_registration_id")):
            raise WorkspaceError(409, {"code": "screen_unavailable", "reason": "not_installed"})
        if row.get("user_id") != user or row.get("project_id") != project:
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
        return row

    async def _admitted(
        self, user: str, project: str, *, require_entitled: bool = False
    ) -> tuple[dict, dict, object]:
        context, grant = await run_blocking(
            self.service.context, user, project, ProjectAction.AGENT_RUN
        )
        if require_entitled:
            await self._require_desktop_entitled(user, grant)
        host_row = context.get("workbench") if isinstance(context, dict) else None
        row = self._validate_personal_agent_row(
            await self._lookup_personal_agent(user, project, host_row=host_row), user, project
        )
        return row, context, grant

    async def _ensure_personal_agent_ready(
        self,
        user: str,
        project: str,
        row: dict | None,
        *,
        host_row: dict | None = None,
    ) -> dict | None:
        """Lazily provision or wake the caller's Personal Agent VM (or Sprites 1.0 single-host) for Screen access."""
        if row is not None:
            row = self._validate_personal_agent_row(row, user, project)
            if row.get("state") == "running":
                return row
        policy_profile = (
            binding_profile(row.get("binding"))
            if row is not None and row.get("binding") and row.get("state") != "retired"
            else PROFILES[PERSONAL_AGENT_PROFILE]
        )
        policy_stream = next(
            item
            for item in resolve_features(
                policy_profile, (row or {}).get("sandbox_settings")
            )
            if item["id"] == "screen_stream"
        )
        if not policy_stream["enabled"] or policy_stream["preview"]:
            raise WorkspaceError(
                409,
                {
                    "code": "screen_unavailable",
                    "reason": policy_stream["reason"] or "preview",
                },
            )

        open_fn = getattr(self.service, "open_personal_agent", None)
        if not callable(open_fn):
            return row

        row = self._validate_personal_agent_row(await open_fn(user, project), user, project)
        if row.get("state") == "running":
            return row

        single_host_id = row["id"] if _is_single_host_row(row) else None
        repo = getattr(self.service, "repository", None)
        repo_get = getattr(repo, "get", None)
        deadline = time.monotonic() + max(0.0, self.wake_wait_seconds)
        while row and row.get("state") != "running":
            if row.get("operation_error") or row.get("state") in {"retained", "cleanup_pending"}:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            await asyncio.sleep(min(self.wake_poll_seconds, remaining))
            if single_host_id and callable(repo_get):
                refreshed = await run_blocking(repo_get, single_host_id)
            else:
                refreshed = await self._lookup_personal_agent(user, project, host_row=host_row)
            if refreshed is not None:
                row = self._validate_personal_agent_row(refreshed, user, project)
        return row

    async def _ensure_on_demand_desktop_ready(self, row: dict) -> None:
        """Non-blocking bounded wait for first-time Desktop/Browser installation on providers without custom images."""
        caps = binding_capabilities(row.get("binding"), row.get("resource"))
        if caps.custom_images or not caps.provisioning_hooks:
            return
        resource = row.get("resource") or {}
        computer_id = str(resource.get("resource_id") or row.get("id") or "")
        if not computer_id:
            return
        channel_factory = getattr(self.service, "channel_factory", None)
        if not callable(channel_factory):
            return

        if provisioning.is_layered_resource(resource):
            family = platform_family(row.get("binding"), resource)
            plan_payload = provisioning.plan(
                binding_profile(row.get("binding")),
                entitled=lambda _feature: True,
                platform=family,
            )
            desktop_ids = provisioning.feature_layer_ids(family, "desktop", when="background")
            task = provisioning.schedule_background(
                row,
                channel_factory,
                plan_payload,
                ids=desktop_ids,
                task_key=computer_id,
            )
            if task is None:
                return
            try:
                await asyncio.wait_for(
                    asyncio.shield(task), timeout=max(0.5, self.wake_wait_seconds)
                )
            except TimeoutError:
                raise WorkspaceError(
                    409,
                    {
                        "code": "workbench_not_running",
                        "state": "starting",
                        "retryable": True,
                    },
                ) from None
            except Exception as exc:
                logger.warning(
                    "on_demand_desktop_install_failed",
                    extra={
                        "workbench_id": row.get("id"),
                        "resource_id": computer_id,
                        "error": str(exc)[:300],
                    },
                )
                raise WorkspaceError(
                    503,
                    {"code": "screen_install_failed", "retryable": True},
                ) from exc
            return

        task = _DESKTOP_INSTALL_TASKS.get(computer_id)
        if task is None or task.done():
            if task is not None and task.done():
                _DESKTOP_INSTALL_TASKS.pop(computer_id, None)
                if not task.cancelled() and task.exception() is not None:
                    # Previous attempt failed; start a fresh install attempt below.
                    pass

            async def _install() -> bool:
                host = channel_factory(row)
                try:
                    return await ensure_desktop_installed_for(
                        host.runtime,
                        host,
                        binding=row.get("binding"),
                        resource=row.get("resource"),
                    )
                finally:
                    with suppress(Exception):
                        await host.runtime.aclose()

            task = asyncio.create_task(_install())
            _DESKTOP_INSTALL_TASKS[computer_id] = task

        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=max(0.5, self.wake_wait_seconds))
        except TimeoutError:
            raise WorkspaceError(
                409,
                {
                    "code": "workbench_not_running",
                    "state": "starting",
                    "retryable": True,
                },
            ) from None
        except Exception as exc:
            _DESKTOP_INSTALL_TASKS.pop(computer_id, None)
            logger.warning(
                "on_demand_desktop_install_failed",
                extra={
                    "workbench_id": row.get("id"),
                    "resource_id": computer_id,
                    "error": str(exc)[:300],
                },
            )
            raise WorkspaceError(
                503,
                {"code": "screen_install_failed", "retryable": True},
            ) from exc
        else:
            _DESKTOP_INSTALL_TASKS.pop(computer_id, None)

    async def _require_desktop_entitled(self, user: str, grant) -> None:
        checker = getattr(self.service, "desktop_entitled", None)
        if not callable(checker):
            raise WorkspaceError(503, {"code": "desktop_entitlement_unavailable", "retryable": True})
        entitled, reason = await checker(user, getattr(grant, "org_id", None))
        if not entitled:
            if reason == "membership_required":
                raise WorkspaceError(403, {"code": "membership_required"})
            raise WorkspaceError(
                402,
                {
                    "code": "desktop_plan_required",
                    "reason": reason,
                    "message": "A paid seat in this Space is required to use Cloud Computer Screen",
                },
            )

    @staticmethod
    def _require_stream(row: dict, *, service_name: str | None = "screen") -> None:
        if row["state"] != "running":
            if row.get("operation_error") in BILLING_REFUSALS:
                raise WorkspaceError(402, {"code": row["operation_error"], "retryable": False})
            raise WorkspaceError(409, {"code": "workbench_not_running", "state": row["state"]})
        feature = _screen_feature(row)
        if not feature["enabled"] or feature["preview"]:
            raise WorkspaceError(
                409, {"code": "screen_unavailable", "reason": feature["reason"] or "preview"}
            )
        if service_name is None:
            return
        provider = _runtime_provider(bound_provider(row.get("binding"), row.get("resource")))
        if service_name not in provider.capabilities.streams:
            raise WorkspaceError(409, {"code": "screen_unavailable", "reason": "unsupported"})

    @staticmethod
    def _available_transports(row: dict) -> list[str]:
        provider = _runtime_provider(bound_provider(row.get("binding"), row.get("resource")))
        transports: list[str] = []
        if (
            settings.CLOUD_SCREEN_WEBRTC_ENABLED
            and "screen_signal" in provider.capabilities.streams
        ):
            transports.append("webrtc")
        base_transport = _screen_feature(row)["transport"]
        # A Windows computer streams over WebRTC only: it has no VNC server.
        if (
            base_transport
            and "screen" in provider.capabilities.streams
            and base_transport not in transports
        ):
            transports.append(base_transport)
        return transports

    async def session(
        self,
        user: str,
        project: str,
        *,
        client_country: str | None = None,
        client_region: str | None = None,
    ) -> dict:
        context, grant = await run_blocking(
            self.service.context, user, project, ProjectAction.AGENT_RUN
        )
        await self._require_desktop_entitled(user, grant)
        host_row = context.get("workbench") if isinstance(context, dict) else None
        row = await self._lookup_personal_agent(user, project, host_row=host_row)
        row = await self._ensure_personal_agent_ready(user, project, row, host_row=host_row)
        row = self._validate_personal_agent_row(row, user, project)
        self._require_stream(row, service_name=None)
        transports = self._available_transports(row)
        if not transports:
            raise WorkspaceError(409, {"code": "screen_unavailable", "reason": "unsupported"})
        await self._ensure_on_demand_desktop_ready(row)
        # Opening Cloud Screen is strictly non-destructive: never delete or
        # forcibly upgrade an existing working VM in place. If compute vanished
        # unexpectedly, pause the lost row and enqueue recovery.
        try:
            await self.service.connection(row, capabilities={"screen_stream"})
        except WorkerLost as exc:
            pause_lost = getattr(self.service, "_pause_lost_personal_agent", None)
            if callable(pause_lost):
                await pause_lost(row)
            open_fn = getattr(self.service, "open_personal_agent", None)
            if callable(open_fn):
                await open_fn(user, project)
            raise WorkspaceError(
                409, {"code": "workbench_not_running", "state": "stopped", "retryable": True}
            ) from exc
        ticket, expires = self.tickets.issue(row, user=user)
        region = resolve_region(
            row,
            client_country=client_country,
            client_region=client_region,
        )
        payload = {
            "ticket": ticket,
            "protocol": SUBPROTOCOL,
            "ticket_protocol_prefix": TICKET_PREFIX,
            "transport": transports[-1],
            "transports": transports,
            "region": region,
            "expires_at": expires,
        }
        if "webrtc" in transports:
            servers = await resolve_screen_relays(user_id=user, region=region)
            if servers:
                payload["signal_protocol"] = SIGNAL_SUBPROTOCOL
                payload["ice_servers"] = servers
            else:
                # VNC, where supported, is also Cloud-relayed.
                transports.remove("webrtc")
                if not transports:
                    raise WorkspaceError(503, {"code": "relay_unavailable"})
                if payload["transport"] == "webrtc":
                    payload["transport"] = transports[0]
        return payload

    async def admit(
        self,
        project: str,
        ticket: str,
        *,
        service_name: str = "screen",
    ) -> tuple[dict, dict]:
        """Redeem a ticket and re-establish authority for the stream or signaling bridge."""
        claims = self.tickets.redeem(ticket, project)
        row, context, _ = await self._admitted(claims["sub"], project, require_entitled=True)
        if row["id"] != claims["workbench"] or row["generation"] != claims["generation"]:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})
        self._require_stream(row, service_name=service_name)
        return row, {**context, "user_id": claims["sub"]}

    def _make_heartbeat_check(
        self,
        row: dict,
        viewer: str,
        *,
        service_name: str = "screen",
    ):
        async def check() -> bool:
            current, context, _ = await self._admitted(
                viewer, row["project_id"], require_entitled=True
            )
            if current["id"] != row["id"] or current["generation"] != row["generation"]:
                return False
            self._require_stream(current, service_name=service_name)
            user_kw = {"user": viewer} if viewer != current["user_id"] else {}
            await run_blocking(
                self.service.repository.activity, current, context["revision"], **user_kw
            )
            return True

        return check

    async def bridge(self, websocket, row: dict, context: dict, *, endings=()) -> None:
        viewer = context.get("user_id") or row["user_id"]
        await bridge_vnc(
            self.service,
            websocket,
            row,
            heartbeat_check=self._make_heartbeat_check(row, viewer, service_name="screen"),
            endings=endings,
        )

    async def signal(
        self,
        websocket,
        row: dict,
        context: dict,
        *,
        client_country: str | None = None,
        client_region: str | None = None,
        endings=(),
    ) -> None:
        viewer = context.get("user_id") or row["user_id"]
        region = resolve_region(
            row,
            client_country=client_country,
            client_region=client_region,
        )
        servers = await resolve_screen_relays(user_id=viewer, region=region)
        if not servers:
            raise WorkspaceError(503, {"code": "relay_unavailable"})
        initial_config = {
            "type": "config",
            "region": region,
            "ice_servers": servers,
        }
        await bridge_signal(
            self.service,
            websocket,
            row,
            initial_config=initial_config,
            heartbeat_check=self._make_heartbeat_check(
                row, viewer, service_name="screen_signal"
            ),
            endings=endings,
        )
