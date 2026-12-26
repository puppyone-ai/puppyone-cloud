from pydantic import BaseModel, Field


class JobsSettings(BaseModel):
    FILE_READ_CONCURRENCY: int = Field(default=8, ge=1, le=128)
    FILE_READ_QUEUE_LIMIT: int = Field(default=32, ge=0, le=1024)
    FILE_READ_QUEUE_TIMEOUT_SECONDS: float = Field(default=10, gt=0, le=300)

    # Concurrency boundary (puppy-docs:puppyone/architecture-new/cloud/concurrency.md).
    # Worker threads per Python process for every blocking call made from async
    # code (run_blocking) plus FastAPI def routes/dependencies; shared limit.
    # Replica capacity is roughly this times WEB_CONCURRENCY. Read at start-up.
    BLOCKING_THREAD_LIMIT: int = Field(default=40, gt=0, le=512)
    # Log a warning when the event loop is stalled longer than this; 0 disables.
    EVENT_LOOP_LAG_WARN_MS: int = Field(default=250, ge=0)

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
