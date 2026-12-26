import json
from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator


class RuntimeSettings(BaseModel):
    # Service configuration
    APP_NAME: str = "ContextBase"
    APP_ENV: Literal["development", "test", "staging", "production"] = Field(
        default="development",
        validation_alias=AliasChoices("APP_ENV", "ENVIRONMENT"),
    )
    DEBUG: bool | None = None
    VERSION: str = "0.0.3"

    # Process role chosen by scripts/start-service.sh. Only roles that operate
    # Agent workspaces hold and validate the workspace provider's credentials.
    SERVICE_ROLE: str = "api"

    # Browser-reachable Puppyone web origin used by product links.
    FRONTEND_URL: str = ""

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
