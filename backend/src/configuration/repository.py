from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from src.shared_types.git_pack_limits import (
    DEFAULT_PACK_SCRATCH_BYTES,
    DEFAULT_STORED_PACK_BYTES,
    MAX_RECEIVE_PACK_BYTES,
)


class RepositorySettings(BaseModel):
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
