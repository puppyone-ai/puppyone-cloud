"""Provider-specific credentials and the legacy worker bundle migration."""

import re
from typing import Literal

from pydantic import BaseModel, Field


class SpritesSettings(BaseModel):
    CLOUD_AGENT_SPRITES_TOKEN: str = ""
    CLOUD_AGENT_SPRITES_LEGACY_API_MODE: Literal["v1", "v2"] | None = None
    CLOUD_AGENT_SPRITES_V1_TOKEN: str = ""
    CLOUD_AGENT_SPRITES_V2_TOKEN: str = ""
    CLOUD_AGENT_SPRITES_V1_TARGET_ID: str = "sprites-v1"
    CLOUD_AGENT_SPRITES_V2_TARGET_ID: str = "sprites-v2"
    CLOUD_AGENT_SPRITES_V2_NEW_MEMBERS: bool = True
    CLOUD_AGENT_SPRITES_V2_ORG: str = ""
    # Compatibility selector used only by the old "sprites" deployment alias.
    # - "v1": Sprites 1.0 (single-host Ubuntu Sprite + stdin worker bundle + lazy on-demand desktop)
    # - "v2": Sprites 2.0 (dual-VM Host + Personal Agent + unified OCI image + ServiceGrant mesh)
    # Existing Sprites stay pinned to their recorded api_version so v1/v2 coexist cleanly.
    CLOUD_AGENT_SPRITES_API_MODE: Literal["v1", "v2"] = "v2"
    # Fly Sprites 2 Beta API version header value (only sent for v2 Sprites).
    CLOUD_AGENT_SPRITES_API_VERSION: str = "2026-12-01"
    # Unified digest-pinned OCI image for all new Sprites 2 Cloud Computers (repo@sha256:...).
    CLOUD_AGENT_SPRITES_IMAGE: str = ""
    CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE: str = ""
    # Optional base64-encoded USER:TOKEN read-only registry credential for private OCI pulls.
    CLOUD_AGENT_SPRITES_IMAGE_AUTH: str = ""
    # Default Sprites egress profile for Agent / v1 single-host Sprites ("open" or "standard").
    CLOUD_AGENT_SPRITES_EGRESS_DEFAULT: Literal["open", "standard"] = "open"
    # Per-minute token-bucket rate limit for new Sprite allocations.
    CLOUD_AGENT_SPRITES_CREATE_PER_MINUTE: int = Field(default=10, ge=1, le=600)
    # Sprites 1.0 worker bundle settings (or auto-resolved from baked /opt/runtime/worker.tar.gz).
    CLOUD_AGENT_SPRITES_BUNDLE: str = ""
    CLOUD_AGENT_SPRITES_SHA256: str = ""

    def validate_sprites_artifact(self) -> None:
        selected = self.configured_compute_provider()
        if selected == "sprites_v1":
            from pathlib import Path

            bundle_path = (self.CLOUD_AGENT_SPRITES_BUNDLE or "").strip()
            digest = (self.CLOUD_AGENT_SPRITES_SHA256 or "").strip().lower()
            if not bundle_path and Path("/opt/runtime/worker.tar.gz").is_file():
                bundle_path = "/opt/runtime/worker.tar.gz"
                if not digest and Path("/opt/runtime/worker.sha256").is_file():
                    digest = (
                        Path("/opt/runtime/worker.sha256")
                        .read_text(encoding="utf-8")
                        .strip()
                        .lower()
                    )
            if not bundle_path or not re.fullmatch(r"[a-f0-9]{64}", digest):
                raise ValueError(
                    "Sprites v1 requires CLOUD_AGENT_SPRITES_BUNDLE and 64-hex CLOUD_AGENT_SPRITES_SHA256"
                )
        else:
            if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", self.CLOUD_AGENT_SPRITES_IMAGE):
                raise ValueError("CLOUD_AGENT_SPRITES_IMAGE must be pinned by digest")
            if self.CLOUD_AGENT_SPRITES_IMAGE_AUTH.strip():
                import base64

                try:
                    decoded = base64.b64decode(
                        self.CLOUD_AGENT_SPRITES_IMAGE_AUTH.strip().encode("ascii"),
                        validate=True,
                    ).decode("utf-8")
                except Exception as exc:
                    raise ValueError(
                        "CLOUD_AGENT_SPRITES_IMAGE_AUTH must be valid base64 USER:TOKEN"
                    ) from exc
                if ":" not in decoded:
                    raise ValueError("CLOUD_AGENT_SPRITES_IMAGE_AUTH must encode USER:TOKEN")

    def _validate_sprites_targets(self, providers: set[str]) -> None:
        """Retained workspaces need their own credentials even after a default switch."""
        if "sprites" in providers:
            providers = providers | {f"sprites_{self.CLOUD_AGENT_SPRITES_API_MODE}"}
        active = providers & {"sprites_v1", "sprites_v2"}
        for provider in sorted(active):
            if not self.sprites_token(provider):
                raise ValueError(
                    f"{provider} requires CLOUD_AGENT_{provider.upper()}_TOKEN or a mapped CLOUD_AGENT_SPRITES_TOKEN"
                )
            target = getattr(self, f"CLOUD_AGENT_{provider.upper()}_TARGET_ID").strip()
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}", target):
                raise ValueError(f"Invalid target for {provider}")
        if (
            active
            and self.sprites_token("sprites_v1")
            and self.sprites_token("sprites_v1") == self.sprites_token("sprites_v2")
        ):
            raise ValueError("Sprites generations require separate organization tokens")

    def sprites_token(self, provider: str) -> str:
        """Legacy single-token deployments own exactly one generation."""
        if provider not in {"sprites_v1", "sprites_v2"}:
            raise ValueError("Unknown Sprites provider")
        explicit = getattr(self, f"CLOUD_AGENT_{provider.upper()}_TOKEN").strip()
        if explicit:
            return explicit
        legacy = self.CLOUD_AGENT_SPRITES_LEGACY_API_MODE
        if (
            legacy is None
            and self.CLOUD_AGENT_SANDBOX_PROVIDER == "sprites"
            and not self.CLOUD_AGENT_SPRITES_V1_TOKEN.strip()
            and not self.CLOUD_AGENT_SPRITES_V2_TOKEN.strip()
        ):
            legacy = self.CLOUD_AGENT_SPRITES_API_MODE
        if provider == f"sprites_{legacy}":
            return self.CLOUD_AGENT_SPRITES_TOKEN.strip()
        return ""
