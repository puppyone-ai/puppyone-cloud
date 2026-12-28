import re
from typing import Literal

from pydantic import AliasChoices, Field, model_validator

from src.shared_types.compute_target import SPRITES_TARGETS, TARGETS, canonical_target

from .aliyun_ecs import AliyunEcsSettings
from .sprites import SpritesSettings

WORKSPACE_ROLES = frozenset({"api", "agent_worker", "ssh_gateway"})


class ComputeSettings(SpritesSettings, AliyunEcsSettings):
    # Sandbox configuration
    # - "e2b": Use E2B cloud sandbox (requires E2B_API_KEY)
    # - "docker": Use local Docker container sandbox
    # - "auto": Auto-select (use E2B if E2B_API_KEY is available, otherwise use Docker)
    SANDBOX_TYPE: Literal["e2b", "docker", "auto"] = "auto"
    E2B_API_KEY: str = ""

    # Deployment composition is independent of debug/security settings.
    CLOUD_COMPUTE_ENABLED: bool = True
    DOCKER_ROOTLESS_WORKBENCH: bool = False
    COMPUTE_ISOLATION: Literal["isolated", "trusted_single_tenant"] = "isolated"
    # Only new Agent workspaces use this default. Existing bindings remain pinned.
    CLOUD_AGENT_SANDBOX_PROVIDER: str = "sprites_v2"
    CLOUD_AGENT_MICROVM_TARGET_ID: str = Field(
        default="microvm-local", pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$"
    )
    CLOUD_AGENT_MICROVM_IMAGE: str = ""
    CLOUD_AGENT_MICROVM_RUNTIME: Literal["kata", "io.containerd.kata.v2"] = "kata"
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
    WORKER_ROLES: str = Field(default="sandbox", pattern=r"^(agent|sandbox)(,(agent|sandbox))?$")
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
        selected = self.configured_compute_provider()
        existing = self.retained_compute_providers()
        if selected not in TARGETS:
            raise ValueError("Unsupported Agent sandbox provider")
        fleet = existing | {selected}
        if "microvm" in fleet:
            if self.COMPUTE_ISOLATION != "isolated" or fleet - SPRITES_TARGETS - {"microvm"}:
                raise ValueError("MicroVM requires an isolated engine, never a shared Docker fleet")
            if selected == "microvm" and (
                self.CLOUD_AGENT_COLLAB_MODE != "shared_machine"
                or self.CLOUD_AGENT_SANDBOX_PROFILE != "base"
            ):
                raise ValueError("MicroVM requires the base profile with shared_machine")
            if not self.SANDBOX_REAPER_ENABLED or self.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.strip():
                raise ValueError("MicroVM requires cleanup and no preview features")
            if selected == "microvm":
                if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", self.CLOUD_AGENT_MICROVM_IMAGE):
                    raise ValueError("MicroVM image must be pinned by digest")
                if self.SERVICE_ROLE in WORKSPACE_ROLES:
                    self._validate_sprites_targets(existing)
                return self
        if self.APP_ENV in {"staging", "production"}:
            if self.COMPUTE_ISOLATION == "trusted_single_tenant":
                # An explicit Docker fleet. No inferred provider or cross-trust fallback.
                if self.CLOUD_AGENT_SANDBOX_PROVIDER != "docker" or existing - {"docker"}:
                    raise ValueError("Trusted single-tenant compute requires explicit Docker only")
                if (
                    not self.SANDBOX_REAPER_ENABLED
                    or self.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.strip()
                ):
                    raise ValueError("Docker requires lifecycle cleanup and no preview features")
                return self
            if not existing <= SPRITES_TARGETS | {"microvm", "aliyun_ecs"}:
                raise ValueError("Unsupported retained provider for isolated compute")
            if self.CLOUD_AGENT_ALIYUN_ECS_CLI_PROFILE:
                raise ValueError("The Alibaba CLI profile is for local development only")
            if self.CLOUD_AGENT_SANDBOX_PROVIDER == "docker":
                raise ValueError("Hosted Cloud Agent requires Sprites (no Docker fallback)")
            # The legacy SANDBOX_TYPE only resolves "auto". Explicit targets
            # never require the name of an unrelated provider to be deployable.
            if self.SERVICE_ROLE in WORKSPACE_ROLES:
                if selected not in SPRITES_TARGETS:
                    raise ValueError("Hosted Cloud Agent requires a Sprites provider")
                self._validate_sprites_targets(existing | {selected})
                self.validate_sprites_artifact()
            if self.APP_ENV == "production" and self.CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES.strip():
                raise ValueError("Sandbox preview features are not allowed in production")
            if not self.SANDBOX_REAPER_ENABLED:
                raise ValueError("Hosted sandbox sessions require SANDBOX_REAPER_ENABLED=true")
        return self

    def retained_compute_providers(self) -> set[str]:
        return {
            canonical_target(value.strip(), self.CLOUD_AGENT_SPRITES_API_MODE)
            for value in self.CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS.split(",")
            if value.strip()
        }

    def configured_compute_provider(self) -> str:
        name = self.CLOUD_AGENT_SANDBOX_PROVIDER
        if name == "auto":
            name = self.SANDBOX_TYPE
        if name == "auto":
            name = "e2b" if self.E2B_API_KEY else "docker"
        return canonical_target(name, self.CLOUD_AGENT_SPRITES_API_MODE)

    @model_validator(mode="after")
    def enforce_agent_collaboration_safety(self):
        """Validate pluggable multi-agent collaboration topology requirements."""
        if not self.CLOUD_COMPUTE_ENABLED:
            return self
        if self.APP_ENV in {"staging", "production"} and self.SERVICE_ROLE in WORKSPACE_ROLES:
            target = TARGETS.get(self.configured_compute_provider())
            if self.CLOUD_AGENT_COLLAB_MODE == "fly_host_export" and (
                target is None or target.export == "none"
            ):
                raise ValueError("This provider does not support workspace export")
            if (
                self.CLOUD_AGENT_COLLAB_MODE == "juicefs_shared"
                and not self.CLOUD_AGENT_JUICEFS_META_PREFIX.strip()
            ):
                raise ValueError(
                    "CLOUD_AGENT_COLLAB_MODE='juicefs_shared' requires "
                    "CLOUD_AGENT_JUICEFS_META_PREFIX"
                )
        return self
