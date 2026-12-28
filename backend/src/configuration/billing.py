from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator


class BillingSettings(BaseModel):
    # Product entitlements / billing enforcement.
    # disabled: open-source/self-hosted default, no product limits enforced.
    # local: read a local JSON entitlement snapshot, useful for tests/self-hosted overrides.
    # db: read organization_entitlements, written by PuppyPay through internal API.
    ENTITLEMENTS_MODE: Literal["disabled", "local", "db"] = "disabled"
    BILLING_ENFORCEMENT: Literal["disabled", "shadow", "required"] = "disabled"
    LOCAL_ENTITLEMENTS_FILE: str | None = None

    BILLING_UI_ENABLED: bool = False
    BILLING_WRITES_ENABLED: bool = False
    # Additional purchase fence. "*" preserves the explicit global rollout;
    # a CSV selects canary organizations, and an empty value admits none.
    BILLING_PURCHASE_ORG_IDS: str = Field(
        default_factory=lambda data: (
            "" if data.get("APP_ENV") in {"staging", "production"} else "*"
        ),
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
