from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class StorageSettings(BaseModel):
    # Bounded process-wide pool for Version Engine object fan-out (parallel S3
    # reads/writes inside one storage call). Never borrows request threads.
    VERSION_STORAGE_IO_THREADS: int = Field(default=16, gt=0, le=64)

    # Local storage configuration, mostly using Supabase now
    DATA_PATH: Path = Path("./data")
    STORAGE_TYPE: Literal["json", "db", "supabase"] = "supabase"

    ETL_REDIS_URL: str = ""
    # Browser/CLI-reachable Supabase origin. Empty means SUPABASE_URL is already public.
    SUPABASE_PUBLIC_URL: str = ""

    # Cluster-aware version notifications (ISSUE-015). When set, WebSocket
    # commit_update events are fanned out across replicas via Redis pub/sub.
    # Local development may leave this empty; hosted validation requires it.
    NOTIFICATIONS_REDIS_URL: str = ""

    # Root of legacy host-local Agent workspace directories (lower/, workspaces/).
    # Nothing creates them any more; Project deletion still scrubs leftovers.
    WORKSPACE_BASE_DIR: str = "/tmp/contextbase"
    # These paths contain only reconstructable, authorization-fenced derived
    # state. "persistent" is allowed for local/self-hosted experimentation but
    # hosted startup rejects it until a global cleanup adapter is implemented.
    HOST_DERIVED_STORAGE_MODE: Literal["ephemeral", "persistent"] = "ephemeral"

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
    def enforce_notification_store_safety(self):
        """Repository notifications, independent of authentication."""
        if self.APP_ENV not in {"development", "test"} and not self.NOTIFICATIONS_REDIS_URL:
            raise ValueError("NOTIFICATIONS_REDIS_URL is required outside development/test")
        return self
