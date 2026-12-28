import re
from typing import Annotated, Any

from pydantic import BaseModel, Field, field_validator, model_validator
from pydantic_settings import NoDecode

from src.shared_types.managed_ai_provider import (
    ManagedAIProviderProfile,
    parse_provider_profiles,
)


class InferenceSettings(BaseModel):
    MANAGED_AI_ENABLED: bool = False
    OPERATOR_AI_MODEL: str = ""
    OPERATOR_AI_KEY: str = Field(default="", repr=False)
    OPERATOR_AI_URL: str = ""
    # Signs a PuppyOne Host's 15-minute model tokens (no secret: no tokens).
    MANAGED_AI_MODEL_TOKEN_SECRET: str = ""
    MANAGED_AI_OPENROUTER_KEY: str = ""
    # JSON array of OpenAI-compatible routes; each names its key's environment variable.
    MANAGED_AI_PROVIDERS: Annotated[tuple[ManagedAIProviderProfile, ...], NoDecode] = ()

    @field_validator("MANAGED_AI_PROVIDERS", mode="before")
    @classmethod
    def read_managed_ai_providers(cls, value: Any) -> tuple[ManagedAIProviderProfile, ...]:
        return parse_provider_profiles(value)

    def operator_profile(self) -> ManagedAIProviderProfile:
        return ManagedAIProviderProfile(
            provider="operator",
            base_url=self.OPERATOR_AI_URL,
            api_key_env="OPERATOR_AI_KEY",
            cached_tokens=0,
        )

    @model_validator(mode="after")
    def enforce_managed_ai_safety(self):
        if self.OPERATOR_AI_MODEL or self.OPERATOR_AI_KEY or self.OPERATOR_AI_URL:
            if self.MANAGED_AI_ENABLED or self.SKIP_AUTH or self.BILLING_ENFORCEMENT != "disabled":
                raise ValueError(
                    "Operator inference requires sign-in and disabled managed inference and billing"
                )
            if not self.OPERATOR_AI_KEY.strip() or not re.fullmatch(
                r"[a-zA-Z0-9_./:-]{1,200}", self.OPERATOR_AI_MODEL
            ):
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
    def enforce_model_token_secret_safety(self):
        """A PuppyOne Host's model tokens (``managed_ai.model_tokens``) are signed with
        their own secret: none at all (no tokens), or a dedicated one of 32+ characters."""
        secret = (self.MANAGED_AI_MODEL_TOKEN_SECRET or "").strip()
        if secret and (
            len(secret) < 32
            or secret
            in {
                self.JWT_SECRET,
                self.INTERNAL_API_SECRET,
                self.PUPPYPAY_INTERNAL_API_SECRET,
                self.ACCESS_CREDENTIAL_HASH_SECRET,
                self.MCP_TOKEN_SECRET,
            }
        ):
            raise ValueError(
                "MANAGED_AI_MODEL_TOKEN_SECRET must be dedicated and at least 32 characters"
            )
        return self
