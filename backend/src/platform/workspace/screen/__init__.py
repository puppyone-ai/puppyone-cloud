"""The Cloud Computer's screen: one-time tickets, regional ICE/TURN, VNC bridge,
and WebRTC H.264 SDP/ICE signaling relay.

A renderer never holds the user's session token on a WebSocket. It asks the
authenticated API for a single-use HMAC ticket bound to one user, workspace,
and generation, then connects to either:
- ``/screen/signal`` (WebRTC H.264 signaling; zero video bytes cross the API), or
- ``/screen/stream`` (accelerated VNC/RFB binary bridge fallback).
"""

from __future__ import annotations

from src.platform.sandbox import runtime_provider

from .ice import (
    build_ice_servers,
    choose_screen_region,
    clear_cloudflare_turn_cache,
    fetch_cloudflare_ice_servers,
    mint_turn_credentials,
    resolve_ice_servers,
    resolve_region,
)
from .session import WorkspaceScreen, screen_feature
from .tickets import (
    AUDIENCE,
    SIGNAL_SUBPROTOCOL,
    SUBPROTOCOL,
    TICKET_PREFIX,
    TICKET_SECONDS,
    ScreenTickets,
    ticket_from_protocols,
)
from .vnc_bridge import HEARTBEAT_SECONDS, READ_LIMIT

__all__ = [
    "AUDIENCE",
    "HEARTBEAT_SECONDS",
    "READ_LIMIT",
    "SIGNAL_SUBPROTOCOL",
    "SUBPROTOCOL",
    "TICKET_PREFIX",
    "TICKET_SECONDS",
    "ScreenTickets",
    "WorkspaceScreen",
    "build_ice_servers",
    "choose_screen_region",
    "clear_cloudflare_turn_cache",
    "fetch_cloudflare_ice_servers",
    "mint_turn_credentials",
    "resolve_ice_servers",
    "resolve_region",
    "runtime_provider",
    "screen_feature",
    "ticket_from_protocols",
]
