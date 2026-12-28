from typing import Literal

from pydantic import BaseModel, Field, model_validator


class ScreenSettings(BaseModel):
    # Explicit admission policy, independent of transport and relay vendor.
    SCREEN_ADMISSION: Literal["subscription", "membership"] = "subscription"
    CLOUD_SCREEN_DEFAULT_REGION: str = "sin"
    # Cloud Computer Screen WebRTC H.264 + regional ICE/TURN edge routing.
    # Remote WebRTC is relay-only. RFB needs a separate provider capability.
    CLOUD_SCREEN_WEBRTC_ENABLED: bool = True
    CLOUD_SCREEN_STUN_URLS: str = "stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302"
    CLOUD_SCREEN_TURN_URLS: str = ""
    # Optional JSON map of region -> list[str] TURN URLs, e.g. {"hkg":["turns:hkg.turn:5349"]}.
    CLOUD_SCREEN_TURN_REGIONAL_URLS: str = ""
    # Shared HMAC-SHA1 secret (RFC 5389 / coturn use-auth-secret) for short-lived TURN credentials.
    CLOUD_SCREEN_TURN_SECRET: str = ""
    CLOUD_SCREEN_TURN_TTL_SECONDS: int = Field(default=3600, ge=60, le=86400)
    # Optional Cloudflare Realtime TURN credentials (1 TB/mo free tier, global anycast edge).
    # When both are set, backend mints short-lived ICE servers via Cloudflare's REST API
    # and can fall back to configured self-hosted TURN. STUN alone cannot carry video.
    CLOUD_SCREEN_CF_TURN_KEY_ID: str = ""
    CLOUD_SCREEN_CF_TURN_API_TOKEN: str = ""
    # Optional JSON map of ISO country/continent -> TURN region, e.g. {"CN":"hkg","JP":"nrt","US":"sjc"}.
    CLOUD_SCREEN_REGION_MAP: str = ""

    @model_validator(mode="after")
    def validate_screen_policy(self):
        if self.SCREEN_ADMISSION == "membership" and getattr(self, "ENTITLEMENTS_MODE", None) != "disabled":
            raise ValueError("Membership-only screens require disabled subscription enforcement")
        return self
