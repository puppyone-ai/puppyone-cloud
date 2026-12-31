from typing import Annotated, Literal

from pydantic import BaseModel, Field, field_validator, model_validator


class DevicesSettings(BaseModel):
    # Inventory APIs stay unavailable until the device gateway and host are accepted.
    HOST_DEVICES_ENABLED: bool = False
    # Percentage of personal accounts offered each module. Omitted keys retain
    # the existing rollout. Use the same setting on API and device gateway.
    HOST_CLIENT_ROLLOUT: dict[
        Literal["agent", "files", "git", "terminal", "exec", "screen", "screen.control", "apps"],
        Annotated[int, Field(strict=True, ge=0, le=100)],
    ] = Field(default_factory=dict)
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
