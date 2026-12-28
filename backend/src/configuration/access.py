from pydantic import BaseModel, model_validator


class AccessSettings(BaseModel):
    # JWT configuration
    JWT_SECRET: str = "ContextBase-256-bit-secret"
    JWT_ALGORITHM: str = "HS256"
    MCP_TOKEN_SECRET: str = "ContextBase-mcp-development-secret"
    MCP_TOKEN_AUDIENCE: str = "puppyone-mcp"
    MCP_TOKEN_TTL_SECONDS: int = 30 * 24 * 60 * 60  # 30 days

    # Test configuration
    SKIP_AUTH: bool = False  # Whether to skip authentication (for test environments only)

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
