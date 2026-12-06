"""WorkspaceScreen session admission, entitlement, transport negotiation, and stream dispatch."""

from __future__ import annotations

import logging
import sys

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

    async def _admitted(
        self, user: str, project: str, *, require_entitled: bool = False
    ) -> tuple[dict, dict, object]:
        context, grant = await run_blocking(
            self.service.context, user, project, ProjectAction.AGENT_RUN
        )
        if require_entitled:
            await self._require_desktop_entitled(user, grant)
        repo = getattr(self.service, "repository", None)
        repo_get = getattr(repo, "personal_agent_get", None)
        if callable(repo_get):
            row = await run_blocking(repo_get, user, project)
        else:
            status_fn = getattr(self.service, "personal_agent_status", None)
            row = await run_blocking(status_fn, user, project) if callable(status_fn) else None
        if row is None or (row.get("is_default") and not row.get("agent_registration_id")):
            raise WorkspaceError(409, {"code": "screen_unavailable", "reason": "not_installed"})
        if row.get("user_id") != user or row.get("project_id") != project:
            raise WorkspaceError(403, {"code": "personal_agent_ownership_mismatch"})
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

    async def session(
        self,
        user: str,
        project: str,
        *,
        client_country: str | None = None,
        client_region: str | None = None,
    ) -> dict:
        row, _, _ = await self._admitted(user, project, require_entitled=True)
        self._require_stream(row)
        # Opening Cloud Screen is strictly non-destructive: never delete or
        # forcibly upgrade an existing working VM in place.
        await self.service.connection(row, capabilities={"screen_stream"})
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
