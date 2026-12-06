"""WorkspaceScreen session admission, entitlement, transport negotiation, and stream dispatch."""

from __future__ import annotations

import logging
import sys
import time

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.sandbox import binding_profile, resolve_features
from src.shared_types.grants import ProjectAction

from ..errors import WorkspaceError
from .ice import resolve_ice_servers, resolve_region
from .tickets import SIGNAL_SUBPROTOCOL, SUBPROTOCOL, TICKET_PREFIX, ScreenTickets
from .vnc_bridge import bridge_vnc
from .webrtc_signaling import bridge_signal

logger = logging.getLogger(__name__)

# Cooldown for failed best-effort stale-image refreshes so a non-upgradeable
# workspace (e.g. provider 403 on legacy app token) never pays repeated channel
# invalidations on every screen reconnect.
_IMAGE_REFRESH_COOLDOWN_SECONDS = 600.0
_FAILED_IMAGE_REFRESHES: dict[tuple[str, str], float] = {}


def clear_screen_image_refresh_cooldown() -> None:
    """Clear the best-effort stale-image refresh cooldown cache (used in tests)."""
    _FAILED_IMAGE_REFRESHES.clear()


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
    def __init__(self, service, tickets: ScreenTickets | None = None):
        self.service = service
        self.tickets = tickets or ScreenTickets()

    async def _admitted(self, user: str, project: str) -> tuple[dict, dict, object]:
        context, grant = await run_blocking(
            self.service.context, user, project, ProjectAction.AGENT_RUN
        )
        row = context["workbench"]
        if row is None:
            raise WorkspaceError(404, {"code": "workbench_not_found"})
        return row, context, grant

    async def _require_desktop_entitled(self, user: str, grant) -> None:
        checker = getattr(self.service, "desktop_entitled", None)
        if not callable(checker):
            return
        entitled, reason = await checker(user, getattr(grant, "org_id", None))
        if not entitled:
            raise WorkspaceError(
                402,
                {
                    "code": "desktop_plan_required",
                    "reason": reason,
                    "message": "Upgrade your plan or top up credits to use Cloud Computer Screen",
                },
            )

    @staticmethod
    def _require_stream(row: dict, *, service_name: str = "screen") -> None:
        if row["state"] != "running":
            raise WorkspaceError(409, {"code": "workbench_not_running", "state": row["state"]})
        feature = _screen_feature(row)
        if not feature["enabled"] or feature["preview"]:
            raise WorkspaceError(
                409, {"code": "screen_unavailable", "reason": feature["reason"] or "preview"}
            )
        provider = _runtime_provider((row.get("binding") or {}).get("provider"))
        if service_name not in provider.capabilities.streams:
            raise WorkspaceError(409, {"code": "screen_unavailable", "reason": "unsupported"})

    @staticmethod
    def _available_transports(row: dict) -> list[str]:
        provider = _runtime_provider((row.get("binding") or {}).get("provider"))
        transports: list[str] = []
        if (
            settings.CLOUD_SCREEN_WEBRTC_ENABLED
            and "screen_signal" in provider.capabilities.streams
        ):
            transports.append("webrtc")
        base_transport = _screen_feature(row)["transport"]
        if base_transport and base_transport not in transports:
            transports.append(base_transport)
        return transports

    async def _maybe_refresh_stale_image(self, user: str, row: dict) -> dict:
        """Best-effort upgrade of an idle Cloud Computer pinned to an older sandbox
        image digest in place (preserving `/data` volume).

        Strictly fail-open: any refresh error (busy task, provider auth 403 on a
        legacy dedicated Fly app, transient timeout, etc.) is logged and ignored so
        an optional WebRTC upgrade can NEVER prevent opening a working screen.
        """
        lifecycle = getattr(self.service, "lifecycle", None)
        artifact = (row.get("binding") or {}).get("artifact")
        workbench_id = str(row.get("id") or "")
        if (
            not settings.CLOUD_SCREEN_WEBRTC_ENABLED
            or lifecycle is None
            or not callable(getattr(lifecycle, "apply_profile", None))
            or row.get("state") != "running"
            or not row.get("resource")
            or not artifact
        ):
            return row
        cooldown_key = (workbench_id, str(artifact))
        now = time.monotonic()
        if _FAILED_IMAGE_REFRESHES.get(cooldown_key, 0.0) > now:
            return row
        try:
            return await lifecycle.apply_profile(row, user=user, refresh_artifact=True)
        except Exception as exc:
            detail = getattr(exc, "detail", None)
            code = detail.get("code") if isinstance(detail, dict) else str(exc) or type(exc).__name__
            if code != "workbench_busy":
                # Keep cache bounded while cooling down non-busy failures (e.g. provider 403).
                if len(_FAILED_IMAGE_REFRESHES) > 512:
                    _FAILED_IMAGE_REFRESHES.clear()
                _FAILED_IMAGE_REFRESHES[cooldown_key] = now + _IMAGE_REFRESH_COOLDOWN_SECONDS
            logger.warning(
                "screen_image_refresh_skipped",
                extra={
                    "workbench_id": workbench_id,
                    "reason": type(exc).__name__,
                    "code": code,
                },
            )
            return row

    async def session(
        self,
        user: str,
        project: str,
        *,
        client_country: str | None = None,
        client_region: str | None = None,
    ) -> dict:
        row, _, grant = await self._admitted(user, project)
        await self._require_desktop_entitled(user, grant)
        self._require_stream(row)
        # Upgrade idle legacy workspaces pinned to pre-WebRTC image digests in place
        # (preserving `/data` disk; safely skipped if an Agent run is active).
        row = await self._maybe_refresh_stale_image(user, row)
        # The running image must declare the capability, not only the Profile.
        # Legacy pre-unified workspaces missing `screen_stream` self-heal once in
        # place while preserving their persistent workspace disk.
        try:
            await self.service.connection(row, capabilities={"screen_stream"})
        except WorkspaceError as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            lifecycle = getattr(self.service, "lifecycle", None)
            if (
                detail.get("code") == "workspace_capability_missing"
                and lifecycle is not None
                and callable(getattr(lifecycle, "apply_profile", None))
            ):
                row = await lifecycle.apply_profile(row, user=user, refresh_artifact=True)
                await self.service.connection(row, capabilities={"screen_stream"})
            else:
                raise
        ticket, expires = self.tickets.issue(row, user=user)
        transports = self._available_transports(row)
        region = resolve_region(
            row,
            client_country=client_country,
            client_region=client_region,
        )
        payload = {
            "ticket": ticket,
            "protocol": SUBPROTOCOL,
            "ticket_protocol_prefix": TICKET_PREFIX,
            "transport": _screen_feature(row)["transport"],
            "transports": transports,
            "region": region,
            "expires_at": expires,
        }
        if "webrtc" in transports:
            payload["signal_protocol"] = SIGNAL_SUBPROTOCOL
            payload["ice_servers"] = await resolve_ice_servers(user_id=user, region=region)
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
        row, context, grant = await self._admitted(claims["sub"], project)
        if row["id"] != claims["workbench"] or row["generation"] != claims["generation"]:
            raise WorkspaceError(409, {"code": "workbench_generation_changed"})
        await self._require_desktop_entitled(claims["sub"], grant)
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
            current, context, grant = await self._admitted(viewer, row["project_id"])
            if current["id"] != row["id"] or current["generation"] != row["generation"]:
                return False
            await self._require_desktop_entitled(viewer, grant)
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
        initial_config = {
            "type": "config",
            "region": region,
            "ice_servers": await resolve_ice_servers(user_id=viewer, region=region),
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
