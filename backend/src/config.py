import json
import re
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from src.shared_types.git_pack_limits import (
    DEFAULT_PACK_SCRATCH_BYTES,
    DEFAULT_STORED_PACK_BYTES,
    MAX_RECEIVE_PACK_BYTES,
)
from src.shared_types.managed_ai_provider import (
    ManagedAIProviderProfile,
    parse_provider_profiles,
)

# Roles that operate Agent workspaces (open, files, SSH, lifecycle).
WORKSPACE_ROLES = frozenset({"api", "agent_worker", "ssh_gateway"})
# Roles that hold chat platform secrets (never workspace provider secrets for chat_gateway).
CHAT_APP_ROLES = frozenset({"api", "chat_gateway"})


class Settings(BaseSettings):
    FILE_READ_CONCURRENCY: int = Field(default=8, ge=1, le=128)
    FILE_READ_QUEUE_LIMIT: int = Field(default=32, ge=0, le=1024)
    FILE_READ_QUEUE_TIMEOUT_SECONDS: float = Field(default=10, gt=0, le=300)

    """Application configuration"""

    model_config = SettingsConfigDict(
        env_file=".env", case_sensitive=True, extra="ignore", env_file_encoding="utf-8"
    )

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls,
        init_settings,
        env_settings,
        dotenv_settings,
        file_secret_settings,
    ):
        # Explicit constructor/launch settings win; .env supplies local defaults.
        return (
            init_settings,
            env_settings,
            dotenv_settings,
            file_secret_settings,
        )

    # Service configuration
    APP_NAME: str = "ContextBase"
    APP_ENV: Literal["development", "test", "staging", "production"] = Field(
        default="development",
        validation_alias=AliasChoices("APP_ENV", "ENVIRONMENT"),
    )
    DEBUG: bool | None = None
    VERSION: str = "0.0.3"

    # Concurrency boundary (puppy-docs:puppyone/architecture-new/cloud/concurrency.md).
    # Worker threads per Python process for every blocking call made from async
    # code (run_blocking) plus FastAPI def routes/dependencies; shared limit.
    # Replica capacity is roughly this times WEB_CONCURRENCY. Read at start-up.
    BLOCKING_THREAD_LIMIT: int = Field(default=40, gt=0, le=512)
    # Log a warning when the event loop is stalled longer than this; 0 disables.
    EVENT_LOOP_LAG_WARN_MS: int = Field(default=250, ge=0)
    # Bounded process-wide pool for Version Engine object fan-out (parallel S3
    # reads/writes inside one storage call). Never borrows request threads.
    VERSION_STORAGE_IO_THREADS: int = Field(default=16, gt=0, le=64)

    # Local storage configuration, mostly using Supabase now
    DATA_PATH: Path = Path("./data")
    STORAGE_TYPE: Literal["json", "db", "supabase"] = "supabase"

    # CORS configuration
    ALLOWED_HOSTS: list[str] | None = None

    @staticmethod
    def _parse_hosts_string(raw: str) -> list[str]:
        """Parse a string value into a list of host strings."""
        if raw.startswith("["):
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError as exc:
                raise ValueError(
                    "ALLOWED_HOSTS must be a JSON array or comma-separated string"
                ) from exc
            if not isinstance(parsed, list):
                raise ValueError("ALLOWED_HOSTS JSON value must be an array")
            return [str(item) for item in parsed]
        return [item.strip() for item in raw.split(",")]

    @staticmethod
    def _normalize_host_list(hosts: list[str]) -> list[str]:
        """Strip empty entries and trailing slashes (except for '*')."""
        return [host if host == "*" else host.rstrip("/") for host in hosts if host]

    @field_validator("MANAGED_AI_PROVIDERS", mode="before")
    @classmethod
    def read_managed_ai_providers(cls, value: Any) -> tuple[ManagedAIProviderProfile, ...]:
        return parse_provider_profiles(value)

    @field_validator("ALLOWED_HOSTS", mode="before")
    @classmethod
    def normalize_allowed_hosts(cls, value: Any) -> Any:
        """Supports JSON arrays, single value strings, or comma-separated strings."""
        if value is None:
            return None

        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return []
            hosts = cls._parse_hosts_string(raw)
        elif isinstance(value, list):
            hosts = [str(item).strip() for item in value]
        else:
            return value

        return cls._normalize_host_list(hosts)

    @model_validator(mode="after")
    def apply_runtime_defaults(self):
        """Apply default configuration based on environment to reduce production misconfiguration risk."""
        if self.DEBUG is None:
            self.DEBUG = self.APP_ENV in {"development", "test"}

        # Retain the Desktop orchestrator's explicit public locator override.
        # Existing launchers use it to keep loopback Git remote responses local.
        if self.PUPPYONE_PUBLIC_URL_OVERRIDE.strip():
            self.PUBLIC_URL = self.PUPPYONE_PUBLIC_URL_OVERRIDE.strip()

        if self.ALLOWED_HOSTS is None:
            if self.APP_ENV in {"development", "test"}:
                # Next.js auto-rolls forward (3000 → 3001 → 3002 → …) when
                # an earlier port is occupied (orphan dev servers, other IDE
                # workers, etc.), and a missing entry here surfaces as every
                # OPTIONS preflight returning 400 with no useful UI signal.
                # Cover Next.js (3000-3004) and the Electron/Vite desktop
                # renderer (5173-5177) so a couple of port bumps don't
                # silently break the local stack. Explicit env var
                # ALLOWED_HOSTS still overrides this list for non-default
                # setups.
                dev_ports = [3000, 3001, 3002, 3003, 3004, 5173, 5174, 5175, 5176, 5177]
                self.ALLOWED_HOSTS = [
                    origin
                    for port in dev_ports
                    for origin in (f"http://localhost:{port}", f"http://127.0.0.1:{port}")
                ]
            else:
                self.ALLOWED_HOSTS = ["*"] if self.DEBUG else []

        return self

    @model_validator(mode="after")
    def enforce_skip_auth_safety(self):
        """Refuse to boot if SKIP_AUTH=True outside development/test.

        SKIP_AUTH bypasses ALL authentication and returns a hardcoded mock
        user, both for the platform JWT pipeline (`platform/auth/dependencies`)
        and the hash access-key pipeline (`version_engine/server/auth`). Leaving it
        on in staging/production would expose every endpoint as anonymous.

        Failing fast here means the application crashes at startup instead of
        silently serving an open-door API. There is no legitimate reason to
        ever enable SKIP_AUTH in a non-dev environment, so we refuse to start
        rather than degrade silently.
        """
        if self.SKIP_AUTH and self.APP_ENV not in {"development", "test"}:
            raise ValueError(
                f"SKIP_AUTH=True is only permitted when APP_ENV is "
                f"'development' or 'test'. Got APP_ENV={self.APP_ENV!r}. "
                f"Refusing to start with authentication disabled in "
                f"{self.APP_ENV} — this would expose every endpoint as "
                f"anonymous. Unset SKIP_AUTH or set APP_ENV=development."
            )
        return self

    def operator_profile(self) -> ManagedAIProviderProfile:
        return ManagedAIProviderProfile(
            provider="operator", base_url=self.OPERATOR_AI_URL,
            api_key_env="OPERATOR_AI_KEY", cached_tokens=0,
        )

    @model_validator(mode="after")
    def enforce_managed_ai_safety(self):
        if self.OPERATOR_AI_MODEL or self.OPERATOR_AI_KEY or self.OPERATOR_AI_URL:
            if self.MANAGED_AI_ENABLED or self.SKIP_AUTH or self.BILLING_ENFORCEMENT != "disabled":
                raise ValueError("Operator inference requires sign-in and disabled managed inference and billing")
            if not self.OPERATOR_AI_KEY.strip() or not re.fullmatch(r"[a-zA-Z0-9_./:-]{1,200}", self.OPERATOR_AI_MODEL):
                raise ValueError("Operator inference requires a model and key")
            self.operator_profile()
        if self.MANAGED_AI_ENABLED:
            if self.SKIP_AUTH:
                raise ValueError("Managed AI requires authenticated users; SKIP_AUTH must be false")
            if not self.PUPPYPAY_BASE_URL or len(self.PUPPYPAY_INTERNAL_API_SECRET) < 32:
                raise ValueError("Managed AI requires the private PuppyPay gateway")
            if self.APP_ENV in {"staging", "production"}:
                if not self.PUPPYPAY_BASE_URL.startswith("https://"):
                    raise ValueError("Managed AI requires HTTPS for PuppyPay")
                if (
                    len(self.INTERNAL_API_SECRET) < 32
                    or self.INTERNAL_API_SECRET == self.PUPPYPAY_INTERNAL_API_SECRET
                ):
                    raise ValueError("Managed AI requires distinct service credentials")
        return self

    @model_validator(mode="after")
    def enforce_entitlements_safety(self):
        """Fail closed on contradictory hosted billing configuration."""
        if self.BILLING_ENFORCEMENT != "disabled" and self.ENTITLEMENTS_MODE == "disabled":
            raise ValueError(
                "BILLING_ENFORCEMENT requires ENTITLEMENTS_MODE to be 'db' or 'local'."
            )
        hosted_environment = self.APP_ENV in {"staging", "production"}
        hosted_global_enabled = hosted_environment and self.BILLING_ENFORCEMENT != "disabled"
        hosted_db_projection = hosted_environment and self.ENTITLEMENTS_MODE == "db"
        db_global_enabled = (
            self.ENTITLEMENTS_MODE == "db" and self.BILLING_ENFORCEMENT != "disabled"
        )
        integration_enabled = (
            hosted_global_enabled
            or hosted_db_projection
            or db_global_enabled
            or any(
                (
                    self.BILLING_UI_ENABLED,
                    self.BILLING_WRITES_ENABLED,
                    self.SEAT_BILLING_MODE != "disabled",
                    self.RUNTIME_METERING_MODE != "disabled",
                    self.STORAGE_ENFORCEMENT_MODE != "disabled",
                )
            )
        )
        if integration_enabled and not self.PUPPYPAY_BASE_URL:
            raise ValueError("PUPPYPAY_BASE_URL is required when billing integration is enabled")
        if integration_enabled:
            if self.ENTITLEMENTS_MODE != "db":
                raise ValueError("Hosted billing integration requires ENTITLEMENTS_MODE='db'")
            if len(self.PUPPYPAY_INTERNAL_API_SECRET) < 32:
                raise ValueError("PUPPYPAY_INTERNAL_API_SECRET must contain at least 32 characters")
        if (
            self.APP_ENV in {"staging", "production"}
            and integration_enabled
            and not self.PUPPYPAY_BASE_URL.startswith("https://")
        ):
            raise ValueError("PUPPYPAY_BASE_URL must use HTTPS in hosted environments")
        if (
            self.APP_ENV in {"staging", "production"}
            and integration_enabled
            and self.PUPPYPAY_INTERNAL_API_SECRET == self.INTERNAL_API_SECRET
        ):
            raise ValueError(
                "PUPPYPAY_INTERNAL_API_SECRET must be distinct from INTERNAL_API_SECRET"
            )
        if self.BILLING_WRITES_ENABLED and not self.BILLING_UI_ENABLED:
            raise ValueError("BILLING_WRITES_ENABLED requires BILLING_UI_ENABLED")
        if self.RUNTIME_AGENT_TIMEOUT_SECONDS > self.RUNTIME_AGENT_MAX_UNITS * 60:
            raise ValueError(
                "RUNTIME_AGENT_TIMEOUT_SECONDS cannot exceed the authorized "
                "RUNTIME_AGENT_MAX_UNITS at 60 seconds per standard RU"
            )
        minimum_recovery_retry = int(self.PUPPYPAY_TIMEOUT_SECONDS * 2) + 5
        if minimum_recovery_retry > self.RUNTIME_BILLING_RECOVERY_RETRY_SECONDS:
            raise ValueError(
                "RUNTIME_BILLING_RECOVERY_RETRY_SECONDS must exceed two PuppyPay transport timeouts"
            )
        return self

    @model_validator(mode="after")
    def enforce_project_deletion_quiescence(self):
        """Keep physical cleanup behind every admitted Git write window.

        A Project delete removes authorization immediately, but a smart-HTTP
        request that already received a runtime grant may still be flushing
        immutable objects.  The S3 bridge has a 30-minute upper wait budget;
        use that as a hard floor even when the Git subprocess timeout is
        configured lower.
        """

        minimum_quiescence = max(self.GIT_SUBPROCESS_TIMEOUT_SECONDS, 30 * 60)
        if minimum_quiescence > self.PROJECT_DELETION_QUIESCENCE_SECONDS:
            raise ValueError(
                "PROJECT_DELETION_QUIESCENCE_SECONDS must be at least "
                f"{minimum_quiescence} seconds so admitted Git writes quiesce "
                "before Project-owned objects are purged."
            )
        return self

    @model_validator(mode="after")
    def enforce_host_derived_storage_ephemerality(self):
        """Hosted local workspaces/Git views must remain disposable caches.

        Durable Project deletion is global, while this process can only scrub
        its own filesystem. Until a shared/distributed cleanup adapter exists,
        accepting persistent replica-local derived storage would create a false
        deletion guarantee, so hosted startup fails closed.
        """

        if (
            self.APP_ENV in {"staging", "production"}
            and self.HOST_DERIVED_STORAGE_MODE != "ephemeral"
        ):
            raise ValueError(
                "Hosted WORKSPACE_BASE_DIR and GIT_VIEW_CACHE_DIR must use "
                "ephemeral derived storage; persistent host storage requires "
                "an explicit shared/distributed cleanup adapter"
            )
        return self

    @model_validator(mode="after")
    def enforce_access_credential_secret_safety(self):
        """Hosted runtimes must use a dedicated stable HMAC secret for Access keys."""
        if self.APP_ENV not in {"development", "test"}:
            secret = (self.ACCESS_CREDENTIAL_HASH_SECRET or "").strip()
            if (
                len(secret) < 32
                or secret == "ContextBase-access-credential-development-secret"
                or secret in {self.JWT_SECRET, self.INTERNAL_API_SECRET}
            ):
                raise ValueError(
                    "ACCESS_CREDENTIAL_HASH_SECRET must be dedicated, non-default, "
                    "and at least 32 characters outside development/test"
                )
        return self

    @model_validator(mode="after")
    def enforce_model_token_secret_safety(self):
        """A PuppyOne Host's model tokens (``managed_ai.model_tokens``) are signed with
        their own secret: none at all (no tokens), or a dedicated one of 32+ characters."""
        secret = (self.MANAGED_AI_MODEL_TOKEN_SECRET or "").strip()
        if secret and (
            len(secret) < 32
            or secret in {
                self.JWT_SECRET, self.INTERNAL_API_SECRET, self.PUPPYPAY_INTERNAL_API_SECRET,
                self.ACCESS_CREDENTIAL_HASH_SECRET, self.MCP_TOKEN_SECRET,
            }
        ):
            raise ValueError(
                "MANAGED_AI_MODEL_TOKEN_SECRET must be dedicated and at least 32 characters"
            )
        return self

    @model_validator(mode="after")
    def enforce_notification_store_safety(self):
        """Repository notifications, independent of authentication."""
        if self.APP_ENV not in {"development", "test"} and not self.NOTIFICATIONS_REDIS_URL:
            raise ValueError("NOTIFICATIONS_REDIS_URL is required outside development/test")
        return self

    @model_validator(mode="after")
    def enforce_device_gateway_safety(self):
        """Device sockets live in one process; multi-worker APIs must forward to it."""
        if self.APP_ENV in {"development", "test"} or not self.HOST_DEVICES_ENABLED:
            return self
        secret = (self.HOST_GATEWAY_INTERNAL_SECRET or "").strip()
        if len(secret) < 32 or secret in {self.JWT_SECRET, self.INTERNAL_API_SECRET}:
            raise ValueError("HOST_GATEWAY_INTERNAL_SECRET must be dedicated and >=32 chars")
        if self.SERVICE_ROLE == "api" and not self.HOST_GATEWAY_INTERNAL_URL:
            raise ValueError("HOST_GATEWAY_INTERNAL_URL is required when device hosts are enabled")
        # Optional: without it, devices and clients use the API's own address and API
        # workers carry their sockets to the gateway over the private network.
        if self.HOST_GATEWAY_PUBLIC_URL and not self.HOST_GATEWAY_PUBLIC_URL.startswith("https://"):
            raise ValueError("HOST_GATEWAY_PUBLIC_URL must be an https origin")
        # Every API worker must sign with the same authority the hosts trust.
        if "BEGIN OPENSSH PRIVATE KEY" not in (self.HOST_SSH_CA_PRIVATE_KEY or ""):
            raise ValueError(
                "HOST_SSH_CA_PRIVATE_KEY (an OpenSSH Ed25519 key) is required when device hosts are enabled"
            )
        return self

    @model_validator(mode="after")
    def enforce_chat_apps_safety(self):
        """Chat platform secrets are read and checked only by api and chat_gateway."""
        platforms = self.chat_app_platforms
        if not platforms or self.SERVICE_ROLE not in CHAT_APP_ROLES:
            return self
        unknown = platforms - {"telegram", "slack", "wecom"}
        if unknown:
            raise ValueError(
                "CHAT_APPS_PLATFORMS has unknown platforms: " + ",".join(sorted(unknown))
            )
        required = {
            "CHAT_APPS_ENCRYPTION_KEY": self.CHAT_APPS_ENCRYPTION_KEY,
            "CHAT_APPS_CODE_HASH_SECRET": self.CHAT_APPS_CODE_HASH_SECRET,
            "FRONTEND_URL": self.FRONTEND_URL,
            "PUBLIC_URL": self.PUBLIC_URL,
        }
        if "telegram" in platforms:
            required |= {
                "CHAT_APPS_TELEGRAM_BOT_TOKEN": self.CHAT_APPS_TELEGRAM_BOT_TOKEN,
                "CHAT_APPS_TELEGRAM_BOT_USERNAME": self.CHAT_APPS_TELEGRAM_BOT_USERNAME,
                "CHAT_APPS_TELEGRAM_WEBHOOK_SECRET": self.CHAT_APPS_TELEGRAM_WEBHOOK_SECRET,
            }
        if "slack" in platforms:
            required |= {
                "CHAT_APPS_SLACK_CLIENT_ID": self.CHAT_APPS_SLACK_CLIENT_ID,
                "CHAT_APPS_SLACK_CLIENT_SECRET": self.CHAT_APPS_SLACK_CLIENT_SECRET,
                "CHAT_APPS_SLACK_SIGNING_SECRET": self.CHAT_APPS_SLACK_SIGNING_SECRET,
            }
        missing = sorted(name for name, value in required.items() if not (value or "").strip())
        if missing:
            raise ValueError("Chat apps are enabled but missing: " + ", ".join(missing))
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", self.CHAT_APPS_TELEGRAM_WEBHOOK_SECRET or "x"):
            raise ValueError("CHAT_APPS_TELEGRAM_WEBHOOK_SECRET must be 1-256 of A-Za-z0-9_-")
        if self.APP_ENV not in {"development", "test"}:
            if len(
                self.CHAT_APPS_CODE_HASH_SECRET.strip()
            ) < 32 or self.CHAT_APPS_CODE_HASH_SECRET in {
                self.JWT_SECRET,
                self.INTERNAL_API_SECRET,
                self.ACCESS_CREDENTIAL_HASH_SECRET,
            }:
                raise ValueError("CHAT_APPS_CODE_HASH_SECRET must be dedicated and >=32 chars")
            for name in (
                "CHAT_APPS_TELEGRAM_API_BASE",
                "CHAT_APPS_SLACK_API_BASE",
                "CHAT_APPS_SLACK_AUTHORIZE_URL",
            ):
                if not getattr(self, name).startswith("https://"):
                    raise ValueError(f"{name} must be https outside development/test")
            if not self.CHAT_APPS_WECOM_WS_URL.startswith("wss://"):
                raise ValueError("CHAT_APPS_WECOM_WS_URL must be wss outside development/test")
        return self

    @model_validator(mode="after")
    def enforce_jwt_secret_safety(self):
        """Refuse to boot with a weak/default JWT_SECRET outside development/test.

        JWT_SECRET signs user session JWTs and MCP tokens. If the in-source
        default ("ContextBase-256-bit-secret") ever ships to staging/production,
        anyone can forge tokens and bypass authentication. Mirrors
        enforce_skip_auth_safety: fail fast at startup rather than serve a
        forgeable signing key.
        """
        if self.APP_ENV not in {"development", "test"}:
            secret = (self.JWT_SECRET or "").strip()
            if not secret or secret == "ContextBase-256-bit-secret" or len(secret) < 32:
                raise ValueError(
                    "JWT_SECRET must be a strong, non-default value (>=32 chars) "
                    f"outside development/test. Got APP_ENV={self.APP_ENV!r} with a "
                    "missing/default/short secret. Refusing to start with a forgeable "
                    "signing key — set JWT_SECRET to a securely generated random value."
                )
        return self

    @model_validator(mode="after")
    def enforce_mcp_token_secret_safety(self):
        """MCP JWTs have a separate trust domain and always expire."""
        if self.APP_ENV not in {"development", "test"}:
            secret = (self.MCP_TOKEN_SECRET or "").strip()
            if (
                not secret
                or secret == "ContextBase-mcp-development-secret"
                or len(secret) < 32
                or secret == self.JWT_SECRET
            ):
                raise ValueError("MCP_TOKEN_SECRET must be distinct, non-default, and >=32 chars")
            if self.MCP_TOKEN_TTL_SECONDS <= 0:
                raise ValueError("MCP_TOKEN_TTL_SECONDS must be positive")
        return self

    @model_validator(mode="after")
    def enforce_hosted_sandbox_safety(self):
        """A disabled fleet has no provisioning credentials or lifecycle processes."""
        if self.DOCKER_ROOTLESS_WORKBENCH and (
            self.COMPUTE_ISOLATION != "trusted_single_tenant"
            or self.CLOUD_AGENT_SANDBOX_PROVIDER != "docker"
        ):
            raise ValueError("Rootless workbenches require trusted single-tenant Docker")
        if not self.CLOUD_COMPUTE_ENABLED:
            if self.SERVICE_ROLE in {"agent_worker", "ssh_gateway"}:
                raise ValueError("Workspace processes require CLOUD_COMPUTE_ENABLED")
            if self.CLOUD_AGENT_HOST_ENROLLMENT_ENABLED:
                raise ValueError("Cloud Host enrollment requires CLOUD_COMPUTE_ENABLED")
            return self
        if self.APP_ENV in {"staging", "production"}:
            existing = {
                name.strip()
                for name in self.CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS.split(",")
                if name.strip()
            }
            if self.COMPUTE_ISOLATION == "trusted_single_tenant":
                # An explicit Docker fleet. No inferred provider or cross-trust fallback.
                if self.CLOUD_AGENT_SANDBOX_PROVIDER != "docker" or existing - {"docker"}:
                    raise ValueError("Trusted single-tenant compute requires explicit Docker only")
                if not self.SANDBOX_REAPER_ENABLED or self.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.strip():
                    raise ValueError("Docker requires lifecycle cleanup and no preview features")
                return self
            if not existing <= {"sprites", "sprites_v1", "sprites_v2"}:
                raise ValueError("Hosted existing sandbox providers must be Sprites")
            if self.CLOUD_AGENT_SANDBOX_PROVIDER == "docker":
                raise ValueError(
                    "Hosted Cloud Agent requires Sprites (no Docker fallback)"
                )
            if self.SANDBOX_TYPE != "e2b":
                raise ValueError("Hosted SANDBOX_TYPE must be 'e2b' (no Docker fallback)")
            if self.SERVICE_ROLE in WORKSPACE_ROLES:
                self._validate_sprites_targets(existing | {self.CLOUD_AGENT_SANDBOX_PROVIDER})
            if self.SERVICE_ROLE not in WORKSPACE_ROLES:
                # Upload, import, synchronize and the MCP transport never operate a
                # workspace: they neither hold nor validate its provider credentials.
                pass
            elif self.CLOUD_AGENT_SANDBOX_PROVIDER in {"sprites", "sprites_v1", "sprites_v2"}:
                selected = self.CLOUD_AGENT_SANDBOX_PROVIDER
                if selected == "sprites":
                    selected = f"sprites_{self.CLOUD_AGENT_SPRITES_API_MODE}"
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
            else:
                raise ValueError("Hosted Cloud Agent requires a Sprites provider")
            if self.APP_ENV == "production" and self.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.strip():
                raise ValueError("Sandbox preview features are not allowed in production")
            if not self.SANDBOX_REAPER_ENABLED:
                raise ValueError("Hosted sandbox sessions require SANDBOX_REAPER_ENABLED=true")
        return self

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

    @model_validator(mode="after")
    def enforce_agent_collaboration_safety(self):
        """Validate pluggable multi-agent collaboration topology requirements."""
        if not self.CLOUD_COMPUTE_ENABLED:
            return self
        if self.APP_ENV in {"staging", "production"} and self.SERVICE_ROLE in WORKSPACE_ROLES:
            if (
                self.CLOUD_AGENT_COLLAB_MODE == "fly_host_export"
                and self.CLOUD_AGENT_SANDBOX_PROVIDER
                not in {"sprites", "sprites_v1", "sprites_v2"}
            ):
                raise ValueError(
                    "CLOUD_AGENT_COLLAB_MODE='fly_host_export' requires "
                    "a Sprites deployment with host export"
                )
            if self.CLOUD_AGENT_COLLAB_MODE == "fly_host_export" and (
                self.CLOUD_AGENT_SANDBOX_PROVIDER == "sprites_v1"
                or (
                    self.CLOUD_AGENT_SANDBOX_PROVIDER == "sprites"
                    and self.CLOUD_AGENT_SPRITES_API_MODE == "v1"
                )
            ):
                raise ValueError(
                    "CLOUD_AGENT_COLLAB_MODE='fly_host_export' requires Sprites v2 "
                    "(use 'shared_machine' or 'isolated_branch' on Sprites v1)"
                )
            if (
                self.CLOUD_AGENT_COLLAB_MODE == "juicefs_shared"
                and not self.CLOUD_AGENT_JUICEFS_META_PREFIX.strip()
            ):
                raise ValueError(
                    "CLOUD_AGENT_COLLAB_MODE='juicefs_shared' requires "
                    "CLOUD_AGENT_JUICEFS_META_PREFIX"
                )
        return self

    @model_validator(mode="after")
    def enforce_git_transport_caps(self):
        from src.shared_types.git_pack_limits import PackLimits

        PackLimits(
            receive_bytes=self.GIT_MAX_RECEIVE_PACK_BYTES,
            stored_bytes=self.GIT_MAX_STORED_PACK_BYTES,
            scratch_bytes=self.GIT_PACK_SCRATCH_BYTES,
        )
        if self.APP_ENV not in {"development", "test"} and (
            self.GIT_MAX_RECEIVE_PACK_BYTES <= 0 or self.GIT_MAX_UPLOAD_PACK_BYTES <= 0
        ):
            raise ValueError("Hosted Git transport hard caps must be positive")
        return self

    # JWT configuration
    JWT_SECRET: str = "ContextBase-256-bit-secret"
    JWT_ALGORITHM: str = "HS256"
    MCP_TOKEN_SECRET: str = "ContextBase-mcp-development-secret"
    MCP_TOKEN_AUDIENCE: str = "puppyone-mcp"
    MCP_TOKEN_TTL_SECONDS: int = 30 * 24 * 60 * 60  # 30 days
    ETL_REDIS_URL: str = ""
    # Browser/CLI-reachable Supabase origin. Empty means SUPABASE_URL is already public.
    SUPABASE_PUBLIC_URL: str = ""
    # Browser-reachable Puppyone web origin used by product links.
    FRONTEND_URL: str = ""
    # Cluster-aware version notifications (ISSUE-015). When set, WebSocket
    # commit_update events are fanned out across replicas via Redis pub/sub.
    # Local development may leave this empty; hosted validation requires it.
    NOTIFICATIONS_REDIS_URL: str = ""
    # Inventory APIs stay unavailable until the device gateway and host are accepted.
    HOST_DEVICES_ENABLED: bool = False
    # The lifecycle worker issues a one-time code after mounting the project.
    # It does not serve device sockets, sign SSH certificates or need the gateway keys.
    CLOUD_AGENT_HOST_ENROLLMENT_ENABLED: bool = False
    # Comma-separated Fernet keys (current first); provider keys live in secret
    # mounts, never in a request, repository, database or settings dump.
    MOBILE_PUSH_ENABLED: bool = False
    MOBILE_PUSH_KEYS: str = Field(default="", repr=False, exclude=True)
    MOBILE_PUSH_APNS_KEY_FILE: str = ""
    MOBILE_PUSH_APNS_KEY_ID: str = ""
    MOBILE_PUSH_APNS_TEAM_ID: str = ""
    MOBILE_PUSH_APNS_TOPIC: str = "ai.puppyone.mobile"
    MOBILE_PUSH_APNS_SANDBOX: bool = False
    MOBILE_PUSH_FCM_CREDENTIALS_FILE: str = ""
    # API workers forward device file requests to the single-process device_gateway
    # role at this private address. Empty runs the gateway in-process (dev/test only).
    HOST_GATEWAY_INTERNAL_URL: str = ""
    # Shared only between API workers and the device_gateway on the private network.
    HOST_GATEWAY_INTERNAL_SECRET: str = ""
    # Public origin devices dial for their outbound WebSocket (wss://...).
    HOST_GATEWAY_PUBLIC_URL: str = ""
    # Signs the short-lived SSH user certificates hosts accept (OpenSSH Ed25519
    # private key). Development and test generate one per process when unset.
    HOST_SSH_CA_PRIVATE_KEY: str = ""

    @field_validator("HOST_SSH_CA_PRIVATE_KEY", mode="before")
    @classmethod
    def decode_host_authority(cls, value):
        # Single-line Compose env files cannot portably carry a multiline PEM.
        if isinstance(value, str) and value.startswith("base64:"):
            import base64

            return base64.b64decode(value[7:], validate=True).decode("ascii")
        return value

    # Sandbox configuration
    # - "e2b": Use E2B cloud sandbox (requires E2B_API_KEY)
    # - "docker": Use local Docker container sandbox
    # - "auto": Auto-select (use E2B if E2B_API_KEY is available, otherwise use Docker)
    SANDBOX_TYPE: Literal["e2b", "docker", "auto"] = "auto"
    E2B_API_KEY: str = ""
    # Process role chosen by scripts/start-service.sh. Only roles that operate
    # Agent workspaces hold and validate the workspace provider's credentials.
    SERVICE_ROLE: str = "api"
    # Deployment composition is independent of debug/security settings.
    CLOUD_COMPUTE_ENABLED: bool = True
    DOCKER_ROOTLESS_WORKBENCH: bool = False
    COMPUTE_ISOLATION: Literal["isolated", "trusted_single_tenant"] = "isolated"
    # Only new Agent workspaces use this default. Existing bindings remain pinned.
    CLOUD_AGENT_SANDBOX_PROVIDER: str = "sprites_v2"
    # Existing bindings remain on their provider; new workspaces use the default above.
    CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS: str = ""
    # Profile (platform/sandbox/catalog.py) pinned by new workspaces. Existing
    # bindings keep theirs; bindings without one are "base".
    CLOUD_AGENT_SANDBOX_PROFILE: str = Field(default="base", pattern=r"^[a-z][a-z0-9_-]{0,31}$")
    # Pluggable multi-agent workspace collaboration topology router:
    # - "shared_machine": Tier 1 — invited external Agents execute directly in
    #   the Project's shared default Workspace VM (immediate live-file visibility).
    # - "fly_host_export": Tier 2 — isolated Agent Sprites mounting
    #   /workspace/repo over a Sprites internal service from the Project default Workspace VM.
    # - "juicefs_shared": Tier 3 — isolated Agent Sprites sharing a
    #   per-Project JuiceFS POSIX volume.
    # - "isolated_branch": Legacy mode — each external Agent gets its own VM
    #   and Git branch (refs/heads/agents/<registration_id>).
    CLOUD_AGENT_COLLAB_MODE: Literal[
        "shared_machine",
        "fly_host_export",
        "juicefs_shared",
        "isolated_branch",
    ] = "shared_machine"
    # Transport protocol for Tier 2 (fly_host_export) mount descriptors.
    # Default "nfs_ganesha" uses SSH-tunneled kernel NFSv4.1 (full POSIX + hardlinks + cross-VM flock).
    CLOUD_AGENT_HOST_EXPORT_PROTOCOL: Literal["sshfs", "nfs_ganesha"] = "nfs_ganesha"
    # Metadata namespace prefix for Tier 3 (juicefs_shared) per-project schemas.
    CLOUD_AGENT_JUICEFS_META_PREFIX: str = ""
    # Comma-separated Features withdrawn from every workspace without rebuilding machines.
    CLOUD_AGENT_SANDBOX_DISABLED_FEATURES: str = ""
    # Comma-separated Features reported as previews on Profiles that lack them, for
    # client layout work before their image exists. Never set in production.
    CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES: str = ""
    CLOUD_AGENT_FILE_CHANNEL_IDLE_SECONDS: int = Field(default=300, ge=1, le=3600)
    CLOUD_AGENT_FILE_CHANNEL_LIMIT: int = Field(default=128, ge=1, le=4096)
    CLOUD_SCREEN_DEFAULT_REGION: str = "sin"
    # Cloud Computer Screen WebRTC H.264 + regional ICE/TURN edge routing.
    # Media flows directly peer-to-peer or through the nearest regional TURN relay
    # (never through the Python API server); VNC remains an automatic fallback.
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
    # and falls back gracefully to STUN / self-hosted TURN on network errors.
    CLOUD_SCREEN_CF_TURN_KEY_ID: str = ""
    CLOUD_SCREEN_CF_TURN_API_TOKEN: str = ""
    # Optional JSON map of ISO country/continent -> TURN region, e.g. {"CN":"hkg","JP":"nrt","US":"sjc"}.
    CLOUD_SCREEN_REGION_MAP: str = ""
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
    # Optional base64-encoded USER:TOKEN read-only registry credential for private OCI pulls.
    CLOUD_AGENT_SPRITES_IMAGE_AUTH: str = ""
    # Default Sprites egress profile for Agent / v1 single-host Sprites ("open" or "standard").
    CLOUD_AGENT_SPRITES_EGRESS_DEFAULT: Literal["open", "standard"] = "open"
    # Per-minute token-bucket rate limit for new Sprite allocations.
    CLOUD_AGENT_SPRITES_CREATE_PER_MINUTE: int = Field(default=10, ge=1, le=600)
    # Sprites 1.0 worker bundle settings (or auto-resolved from baked /opt/runtime/worker.tar.gz).
    CLOUD_AGENT_SPRITES_BUNDLE: str = ""
    CLOUD_AGENT_SPRITES_SHA256: str = ""
    CLOUD_AGENT_IMAGE: str = "puppyone-cloud-agent:workspace-v3"
    # Local Docker image for the "desktop" sandbox profile (agent-worker --target desktop).
    CLOUD_AGENT_DESKTOP_IMAGE: str = ""
    CLOUD_AGENT_E2B_TEMPLATE: str = ""
    CLOUD_AGENT_DEFAULT_MODEL: str = ""
    CLOUD_AGENT_MAX_TOKENS: int = Field(default=4096, ge=1, le=32768)
    CLOUD_AGENT_CONTEXT_WINDOW: int = Field(default=131072, ge=16384, le=2000000)
    CLOUD_AGENT_MAX_MODEL_CALLS: int = Field(default=32, ge=1, le=100)
    CLOUD_AGENT_CONCURRENCY: int = Field(default=4, ge=1, le=32)
    # Work admitted by this deployment runs only on workers of the same pool. A
    # local stack sharing a hosted database must use its own pool (dev-<name>).
    AGENT_WORKER_POOL: str = Field(default="default", pattern=r"^[a-z0-9][a-z0-9-]{0,62}$")
    # A stopping worker lets active Runs continue this long, then hands them off.
    # The platform's SIGTERM-to-SIGKILL window must be longer.
    CLOUD_AGENT_SHUTDOWN_GRACE_SECONDS: int = Field(default=20, ge=0, le=600)
    # Modules this worker process runs. Cloud Pi Run claiming is retired (Step 15e):
    # "sandbox" is the sole active module owning machine lifecycle and reclamation.
    # Legacy "agent,sandbox" remains accepted during rollout and maps to "sandbox".
    WORKER_ROLES: str = Field(
        default="sandbox", pattern=r"^(agent|sandbox)(,(agent|sandbox))?$"
    )
    # Docker sandbox dedicated temp directory; only needed when containerized backend controls host Docker
    SANDBOX_TMPDIR: str | None = None
    # Sandbox file download concurrency
    SANDBOX_DOWNLOAD_CONCURRENCY: int = 10
    # Large file streaming threshold (bytes); files exceeding this size use streaming transfer
    SANDBOX_LARGE_FILE_THRESHOLD: int = 50 * 1024 * 1024  # 50MB
    # Sandbox reaper: stops idle unretained executions and retires machines left
    # by the removed Scope Sandbox product. It is part of the lifecycle
    # correctness contract: without it a worker crash can leave paid provider
    # resources alive. SCOPE_SANDBOX_REAPER_* remain accepted as old names.
    SANDBOX_REAPER_ENABLED: bool = Field(
        default=True,
        validation_alias=AliasChoices("SANDBOX_REAPER_ENABLED", "SCOPE_SANDBOX_REAPER_ENABLED"),
    )
    SANDBOX_REAPER_INTERVAL_S: int = Field(
        default=120,
        validation_alias=AliasChoices(
            "SANDBOX_REAPER_INTERVAL_S", "SCOPE_SANDBOX_REAPER_INTERVAL_S"
        ),
    )
    # Root of legacy host-local Agent workspace directories (lower/, workspaces/).
    # Nothing creates them any more; Project deletion still scrubs leftovers.
    WORKSPACE_BASE_DIR: str = "/tmp/contextbase"
    # These paths contain only reconstructable, authorization-fenced derived
    # state. "persistent" is allowed for local/self-hosted experimentation but
    # hosted startup rejects it until a global cleanup adapter is implemented.
    HOST_DERIVED_STORAGE_MODE: Literal["ephemeral", "persistent"] = "ephemeral"

    # Test configuration
    SKIP_AUTH: bool = False  # Whether to skip authentication (for test environments only)

    # ETL configuration
    # - None: Auto mode (disabled by default in local DEBUG, enabled by default in non-DEBUG)
    # - True/False: Force enable/disable (can be overridden via ENABLE_ETL env variable)
    ENABLE_ETL: bool | None = None

    # OCR / Smart-Parse pipeline switch.
    #
    # When False, file ingest requests asking for `mode="ocr_parse"`
    # are silently downgraded to `mode="raw"` (S3 upload + completed
    # task, no MineRU/LLM round-trip). This is intentionally a
    # separate flag from ENABLE_ETL because raw uploads still go
    # through the ETL service (just not the OCR branch) and we
    # want the rest of that pipeline alive.
    #
    # Default False: the smart-parse path is paused while we
    # rework it. Flip to True (or set `ENABLE_OCR=true` in the
    # environment) to bring it back online — no other code change
    # needed; the router branch is preserved as-is.
    ENABLE_OCR: bool = False

    @property
    def etl_enabled(self) -> bool:
        """Whether ETL is enabled (controls both ETL route imports and ETL service startup)"""
        if self.ENABLE_ETL is not None:
            return self.ENABLE_ETL
        return not self.DEBUG

    # Notion configuration
    # Method 1: Internal Integration (simple, only requires API Key)
    NOTION_API_KEY: str = (
        ""  # Format: secret_xxx, obtained from https://www.notion.so/my-integrations
    )
    # Method 2: OAuth (suitable for multi-user scenarios)
    # ========== OAuth configuration ==========
    # Unified format: /oauth/{provider}/callback

    # Notion OAuth configuration
    NOTION_CLIENT_ID: str = ""
    NOTION_CLIENT_SECRET: str = ""
    NOTION_REDIRECT_URI: str = "http://localhost:3000/oauth/notion/callback"

    # GitHub OAuth configuration
    GITHUB_CLIENT_ID: str = ""
    GITHUB_CLIENT_SECRET: str = ""
    GITHUB_REDIRECT_URI: str = "http://localhost:3000/oauth/github/callback"

    # Google OAuth configuration (all Google services share the same OAuth Client)
    GOOGLE_CLIENT_ID: str = ""
    GOOGLE_CLIENT_SECRET: str = ""
    GOOGLE_SHEETS_REDIRECT_URI: str = "http://localhost:3000/oauth/google-sheets/callback"
    GMAIL_REDIRECT_URI: str = "http://localhost:3000/oauth/gmail/callback"
    GOOGLE_DRIVE_REDIRECT_URI: str = "http://localhost:3000/oauth/google-drive/callback"
    GOOGLE_CALENDAR_REDIRECT_URI: str = "http://localhost:3000/oauth/google-calendar/callback"
    GOOGLE_DOCS_REDIRECT_URI: str = "http://localhost:3000/oauth/google-docs/callback"
    GOOGLE_SEARCH_CONSOLE_REDIRECT_URI: str = (
        "http://localhost:3000/oauth/google-search-console/callback"
    )

    # Linear OAuth configuration
    LINEAR_CLIENT_ID: str = ""
    LINEAR_CLIENT_SECRET: str = ""
    LINEAR_REDIRECT_URI: str = "http://localhost:3000/oauth/linear/callback"

    # Airtable OAuth configuration
    AIRTABLE_CLIENT_ID: str = ""
    AIRTABLE_CLIENT_SECRET: str = ""
    AIRTABLE_REDIRECT_URI: str = "http://localhost:3000/oauth/airtable/callback"

    # Inter-service communication
    INTERNAL_API_SECRET: str = ""  # Internal service communication secret
    MCP_SERVER_URL: str = ""  # MCP service address
    ACCESS_CREDENTIAL_HASH_SECRET: str = "ContextBase-access-credential-development-secret"
    # Verification only during key rotation; new credentials always use the primary key.
    ACCESS_CREDENTIAL_PREVIOUS_HASH_SECRET: str = ""
    # Enable issuance only after every API/gateway replica understands parent grants.
    ACCESS_LIFECYCLE_ENABLED: bool = False
    # Agent links that admit their holder without the owner signing in. Closed
    # means none can be created and those already issued stop admitting.
    AGENT_OPEN_LINKS_ENABLED: bool = False

    # Product entitlements / billing enforcement.
    # disabled: open-source/self-hosted default, no product limits enforced.
    # local: read a local JSON entitlement snapshot, useful for tests/self-hosted overrides.
    # db: read organization_entitlements, written by PuppyPay through internal API.
    ENTITLEMENTS_MODE: Literal["disabled", "local", "db"] = "disabled"
    BILLING_ENFORCEMENT: Literal["disabled", "shadow", "required"] = "disabled"
    LOCAL_ENTITLEMENTS_FILE: str | None = None
    MANAGED_AI_ENABLED: bool = False
    OPERATOR_AI_MODEL: str = ""
    OPERATOR_AI_KEY: str = Field(default="", repr=False)
    OPERATOR_AI_URL: str = ""
    # Signs a PuppyOne Host's 15-minute model tokens (no secret: no tokens).
    MANAGED_AI_MODEL_TOKEN_SECRET: str = ""
    MANAGED_AI_OPENROUTER_KEY: str = ""
    # JSON array of OpenAI-compatible routes; each names its key's environment variable.
    MANAGED_AI_PROVIDERS: Annotated[tuple[ManagedAIProviderProfile, ...], NoDecode] = ()
    BILLING_UI_ENABLED: bool = False
    BILLING_WRITES_ENABLED: bool = False
    # Additional purchase fence. "*" preserves the explicit global rollout;
    # a CSV selects canary organizations, and an empty value admits none.
    BILLING_PURCHASE_ORG_IDS: str = Field(
        default_factory=lambda data: "" if data.get("APP_ENV") in {"staging", "production"} else "*",
        max_length=25_728,
    )

    @field_validator("BILLING_PURCHASE_ORG_IDS")
    @classmethod
    def normalize_billing_purchase_org_ids(cls, value: str) -> str:
        if not value.strip():
            return ""
        values = [item.strip() for item in value.split(",")]
        if (
            len(values) > 128
            or any(
                not item
                or len(item) > 200
                or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in item)
                or ("*" in item and item != "*")
                for item in values
            )
            or ("*" in values and len(values) != 1)
        ):
            raise ValueError("BILLING_PURCHASE_ORG_IDS requires explicit IDs or a single wildcard")
        return ",".join(dict.fromkeys(values))

    def billing_purchase_allowed(self, org_id: str) -> bool:
        return bool(org_id) and (
            self.BILLING_PURCHASE_ORG_IDS == "*"
            or org_id in self.BILLING_PURCHASE_ORG_IDS.split(",")
        )

    SEAT_BILLING_MODE: Literal["disabled", "shadow", "required"] = "disabled"
    RUNTIME_METERING_MODE: Literal["disabled", "shadow", "required"] = "disabled"
    STORAGE_ENFORCEMENT_MODE: Literal["disabled", "shadow", "required"] = "disabled"
    PUPPYPAY_BASE_URL: str = ""
    PUPPYPAY_INTERNAL_API_SECRET: str = ""
    PUPPYPAY_TIMEOUT_SECONDS: float = Field(default=10.0, gt=0, le=60)
    ENTITLEMENT_PROVISIONING_INTERVAL_SECONDS: int = Field(default=30, ge=10, le=3600)
    ENTITLEMENT_PROVISIONING_BATCH_SIZE: int = Field(default=25, ge=1, le=100)
    ENTITLEMENT_PROVISIONING_LEASE_SECONDS: int = Field(default=60, ge=10, le=3600)
    SEAT_PROPOSAL_INTERVAL_SECONDS: int = Field(default=30, ge=10, le=3600)
    SEAT_PROPOSAL_BATCH_SIZE: int = Field(default=25, ge=1, le=100)
    SEAT_PROPOSAL_LEASE_SECONDS: int = Field(default=60, ge=10, le=3600)
    RUNTIME_DEFAULT_RESERVATION_UNITS: int = Field(default=10, gt=0, le=10_000)
    RUNTIME_WORKSPACE_MAX_UNITS: int = Field(
        default=10_080,
        gt=0,
        le=1_000_000,
        description="Upper-bound RU reservation for one uncharged interactive Workspace epoch (7 days at 1 RU/min)",
    )
    RUNTIME_AGENT_MAX_UNITS: int = Field(
        default=30,
        gt=0,
        le=10_000,
        description="Upper-bound RU reservation for one Agent execution",
    )
    RUNTIME_AGENT_TIMEOUT_SECONDS: int = Field(default=1800, ge=60, le=86_400)
    RUNTIME_RESERVATION_CLAIM_SECONDS: int = Field(default=120, ge=30, le=3600)
    RUNTIME_BILLING_HEARTBEAT_SECONDS: int = Field(default=300, ge=30, le=3600)
    RUNTIME_BILLING_RECOVERY_INTERVAL_SECONDS: int = Field(default=60, ge=10, le=3600)
    RUNTIME_BILLING_RECOVERY_RETRY_SECONDS: int = Field(default=180, ge=30, le=3600)
    # "rolling": a Cloud Computer is billed by the time it is on, in slices held
    # ahead by PuppyPay and charged at each checkpoint, under the catalog kinds
    # ``computer.personal`` / ``computer.project``. "legacy": one up-front
    # reservation per compute epoch under the old source names. Needs a
    # PuppyPay that knows rolling reservations and a catalog with those kinds.
    RUNTIME_COMPUTER_BILLING: Literal["legacy", "rolling"] = "legacy"
    RUNTIME_CHECKPOINT_SECONDS: int = Field(default=600, ge=60, le=3600)
    # How long a computer keeps running after its hours run out, so the person
    # can top up or save before it goes to sleep.
    RUNTIME_EXHAUSTED_GRACE_SECONDS: int = Field(default=600, ge=0, le=86_400)
    STORAGE_RECONCILIATION_INTERVAL_SECONDS: int = Field(
        default=3600,
        ge=60,
        le=86400,
    )
    STORAGE_RECONCILIATION_MIN_AGE_SECONDS: int = Field(
        default=86400,
        ge=60,
        le=2_592_000,
    )
    STORAGE_RECONCILIATION_BATCH_SIZE: int = Field(default=25, ge=1, le=200)

    # Shared secret for the login-free landing "X → MCP" preview endpoint.
    # When set, /api/v1/landing/preview requires header X-Landing-Secret to
    # match — so only the marketing site's server-side proxy can reach it
    # (the proxy adds CAPTCHA + per-IP rate limiting). Unset = open (dev only).
    LANDING_INGEST_SECRET: str | None = None

    # Abuse control for the public landing preview endpoint.
    # Per-IP sliding-window rate limit (in-process; single-deployment safe).
    LANDING_PREVIEW_RATE_WINDOW: int = 600  # seconds
    LANDING_PREVIEW_RATE_MAX: int = 12  # max previews / window / IP
    # Cloudflare Turnstile secret. When set, /landing/preview requires a valid
    # turnstile token (verified server-side). Unset = CAPTCHA disabled (dev).
    TURNSTILE_SECRET: str | None = None

    # Public access URL (used to generate external API links)
    # - Local development: http://localhost:8000
    # - Railway: https://your-app.railway.app
    # - If not set, it will be auto-inferred from request headers
    PUBLIC_URL: str = ""
    PUPPYONE_PUBLIC_URL_OVERRIDE: str = ""

    # Context Publish configuration
    PUBLISH_DEFAULT_EXPIRES_DAYS: int = 7
    PUBLISH_KEY_LENGTH: int = 16
    PUBLISH_CACHE_TTL_SECONDS: int = 10

    # Git-native version engine hardening.
    REPOSITORY_POLICY: Literal["vm-only", "open"] = "vm-only"
    REPOSITORY_POLICY_FILE: str = ""
    VERSION_OUTBOX_ENABLED: bool = True
    VERSION_OUTBOX_INTERVAL_SECONDS: int = 30
    VERSION_OUTBOX_BATCH_SIZE: int = 50
    # Version-engine request tracing.
    #
    # Development/test can emit every phase so local Save latency is easy to
    # inspect. Staging/production should normally leave this unset/false and
    # rely on slow-request summaries only.
    VERSION_TRACE_ENABLED: bool | None = None
    VERSION_TRACE_SLOW_PHASE_MS: int = 250
    VERSION_TRACE_SLOW_REQUEST_MS: int = 2_000
    # Durable L6 Git view cache root. The cache is rebuildable from Version
    # Engine facts and should live outside the source checkout by default.
    GIT_VIEW_CACHE_DIR: Path = Path("~/.puppyone/git-view-cache")
    # Bound the local git view cache so per-replica disk cannot grow without
    # limit (ISSUE-011). Least-recently-rebuilt views are evicted first. 0
    # disables the respective cap.
    GIT_VIEW_CACHE_MAX_BYTES: int = 5 * 1024 * 1024 * 1024  # 5 GiB
    GIT_VIEW_CACHE_MAX_VIEWS: int = 500

    # Git transport hardening (ISSUE-014). Bound the compressed request body of a
    # push and the wall-clock time of any git subprocess so a hostile client
    # cannot exhaust disk/CPU/memory via an oversized or decompression-bomb pack.
    # Receive policy is independent of completed/cold-read pack resource limits.
    # Zero never disables a receive/storage budget. Lowering receive policy must
    # not make existing packs unreadable. Scratch excludes the HTTP request spool
    # and other workers/cache entries; provision deployment disk separately.
    # A push never accepts more than 2 GiB on the wire. Completed thin packs
    # need independent headroom; these are disk budgets, not RAM allocations.
    GIT_MAX_RECEIVE_PACK_BYTES: int = Field(
        default=MAX_RECEIVE_PACK_BYTES, gt=0, le=MAX_RECEIVE_PACK_BYTES
    )
    GIT_MAX_STORED_PACK_BYTES: int = Field(default=DEFAULT_STORED_PACK_BYTES, gt=0)
    GIT_PACK_SCRATCH_BYTES: int = Field(default=DEFAULT_PACK_SCRATCH_BYTES, gt=0)
    GIT_MAX_UPLOAD_PACK_BYTES: int = 16 * 1024 * 1024  # 16 MiB fetch-negotiation cap
    # Total logical traversal/verification work, not a RAM or expanded-spool
    # allocation. Shared by native reads, publication and derived projection.
    # Preserve the environment name; zero never disables the finite work cap.
    GIT_MAX_EXPANDED_BYTES: int = Field(default=8 * 1024**3, gt=0, le=8 * 1024**3)
    GIT_SUBPROCESS_TIMEOUT_SECONDS: int = 300  # per git invocation
    # Admission is local to each Python process, including retained responses.
    # Size against aggregate CPU/RAM/scratch across all processes and replicas.
    # Read at startup; changing this setting requires restarting the workers.
    GIT_MAX_CONCURRENT_OPERATIONS: int = Field(default=2, gt=0)

    VERSION_OBJECT_GC_ENABLED: bool = False
    VERSION_OBJECT_GC_DRY_RUN: bool = True
    VERSION_OBJECT_GC_INTERVAL_SECONDS: int = 60 * 60
    VERSION_OBJECT_GC_RETENTION_SECONDS: int = 7 * 24 * 60 * 60
    VERSION_OBJECT_GC_QUARANTINE_SECONDS: int = 7 * 24 * 60 * 60
    VERSION_OBJECT_GC_MAX_PROJECTS_PER_RUN: int = 25
    VERSION_OBJECT_GC_MAX_DELETE_PER_PROJECT: int = 1000
    VERSION_OBJECT_GC_REQUIRED_DRY_RUN_DAYS: int = 7
    VERSION_OBJECT_GC_PROJECT_ALLOWLIST: str = ""

    # Project deletion is immediately authoritative in Postgres; Project-owned
    # S3 prefixes are removed by this durable, retryable control-plane worker.
    PROJECT_DELETION_CLEANUP_ENABLED: bool = True
    PROJECT_DELETION_CLEANUP_INTERVAL_SECONDS: int = Field(default=60, ge=10, le=3600)
    PROJECT_DELETION_QUIESCENCE_SECONDS: int = Field(default=3600, ge=1800, le=86_400)
    PROJECT_DELETION_VERIFY_DELAY_SECONDS: int = Field(default=60, ge=10, le=3600)
    PROJECT_DELETION_CLEANUP_LEASE_SECONDS: int = Field(default=3600, ge=300, le=86_400)

    # Project rows are prepared transactionally but stay invisible while the
    # initial root ref remains owned by L5. Resume any operation interrupted
    # between those durable facts through VersionWriteEngine.initialize_project_tree.
    PROJECT_INITIALIZATION_RECONCILE_ENABLED: bool = True
    PROJECT_INITIALIZATION_RECONCILE_INTERVAL_SECONDS: int = Field(
        default=30,
        ge=10,
        le=3600,
    )
    PROJECT_INITIALIZATION_RECONCILE_LEASE_SECONDS: int = Field(
        default=300,
        ge=30,
        le=3600,
    )
    PROJECT_INITIALIZATION_MAX_ATTEMPTS: int = Field(default=8, ge=1, le=100)

    # Post-commit tree-closure tripwire. When on, every product write verifies
    # the freshly-published root resolves its entire subtree closure and fails
    # loud (MissingBlobError) on a dangling tree. Off by default: the walk is
    # O(tree) per write. Builders are proven complete by unit test; enable this
    # for prod paranoia or incident triage. See ProductOperationAdapter.
    VERSION_VERIFY_TREE_CLOSURE_ON_WRITE: bool = False

    # Background primary-loose-object integrity scan (runbook §8①).
    # Disabled + diagnosis-only by default; ops flips _HEAL on after
    # observing the dry-run "ticket" log lines.
    VERSION_INTEGRITY_SCAN_ENABLED: bool = False
    VERSION_INTEGRITY_SCAN_HEAL: bool = False
    VERSION_INTEGRITY_SCAN_INTERVAL_SECONDS: int = 6 * 60 * 60
    VERSION_INTEGRITY_SCAN_MAX_PROJECTS_PER_RUN: int = 25

    # Shadow-snapshot TTL reaper (GAP-10). Shadow snapshots are an
    # ephemeral, best-effort projection of a teammate's un-pushed working
    # tree; once stale they only leak a DB row + an S3 manifest.json. The
    # reaper deletes snapshots not refreshed within the TTL. Enabled by
    # default with a generous 14-day window.
    SHADOW_SNAPSHOT_REAPER_ENABLED: bool = True
    SHADOW_SNAPSHOT_TTL_SECONDS: int = 14 * 24 * 60 * 60
    SHADOW_SNAPSHOT_REAPER_INTERVAL_SECONDS: int = 6 * 60 * 60
    SHADOW_SNAPSHOT_REAPER_MAX_PER_RUN: int = 500

    # Integration sync-run lease. Active sync runs must renew this lease while
    # executing; the reaper fails expired rows so a crashed worker cannot block a
    # connection lane indefinitely.
    SYNC_RUN_LEASE_SECONDS: int = 30 * 60
    SYNC_RUN_HEARTBEAT_INTERVAL_SECONDS: int = 60
    SYNC_RUN_REAPER_ENABLED: bool = True
    SYNC_RUN_REAPER_INTERVAL_SECONDS: int = 5 * 60
    SYNC_RUN_REAPER_MAX_PER_RUN: int = 100

    # One-time import-job reaper. Active import rows (QUEUED/RUNNING) untouched
    # for longer than the stale window mean a dead worker / never-consumed job;
    # the reaper fails them so they don't sit active forever. The reaper floors
    # the stale window above the import worker job_timeout so a live job (which
    # ARQ kills at job_timeout) is never reaped.
    IMPORT_JOB_REAPER_ENABLED: bool = True
    IMPORT_JOB_REAPER_INTERVAL_SECONDS: int = 5 * 60
    IMPORT_JOB_STALE_SECONDS: int = 60 * 60
    IMPORT_JOB_REAPER_MAX_PER_RUN: int = 100

    # Upload-job reaper. Upload finalize runs inline in the API request (not a
    # worker), so a job only stays `running` forever if the API process died
    # mid-finalize. The stale window must exceed the max HTTP request lifetime so
    # a legitimately long finalize is never reaped (1h >> any request timeout).
    UPLOAD_JOB_REAPER_ENABLED: bool = True
    UPLOAD_JOB_REAPER_INTERVAL_SECONDS: int = 5 * 60
    UPLOAD_JOB_STALE_SECONDS: int = 60 * 60
    UPLOAD_JOB_REAPER_MAX_PER_RUN: int = 100

    # Chat apps (Telegram, Slack, WeCom). Empty CHAT_APPS_PLATFORMS turns the
    # feature off: platform callbacks answer 404 and chat_gateway idles.
    CHAT_APPS_PLATFORMS: str = ""
    # Base64 of 32 bytes (AES-256-GCM) for customer platform secrets, with its key id.
    CHAT_APPS_ENCRYPTION_KEY: str = ""
    CHAT_APPS_ENCRYPTION_KID: str = "chat-1"
    # HMAC key for one-time link codes; only hashes are stored.
    CHAT_APPS_CODE_HASH_SECRET: str = ""
    CHAT_APPS_TELEGRAM_BOT_TOKEN: str = ""
    CHAT_APPS_TELEGRAM_BOT_USERNAME: str = ""
    CHAT_APPS_TELEGRAM_WEBHOOK_SECRET: str = ""
    CHAT_APPS_TELEGRAM_API_BASE: str = "https://api.telegram.org"
    CHAT_APPS_TELEGRAM_LINK_BASE: str = "https://t.me"
    CHAT_APPS_SLACK_CLIENT_ID: str = ""
    CHAT_APPS_SLACK_CLIENT_SECRET: str = ""
    CHAT_APPS_SLACK_SIGNING_SECRET: str = ""
    CHAT_APPS_SLACK_API_BASE: str = "https://slack.com/api"
    CHAT_APPS_SLACK_AUTHORIZE_URL: str = "https://slack.com/oauth/v2/authorize"
    CHAT_APPS_WECOM_WS_URL: str = "wss://openws.work.weixin.qq.com"
    # WeCom long connections one gateway process holds; more instances share the rest.
    CHAT_APPS_WECOM_MAX_CONNECTIONS: int = 200

    @property
    def chat_app_platforms(self) -> frozenset[str]:
        return frozenset(p.strip() for p in self.CHAT_APPS_PLATFORMS.split(",") if p.strip())

    # Database provider sensitive config encryption (AES-256-GCM)
    # Base64-encoded string of 32-byte key
    DB_CONNECTOR_ENCRYPTION_KEY: str = ""
    DB_CONNECTOR_ENCRYPTION_KID: str = "k1"


settings = Settings()
