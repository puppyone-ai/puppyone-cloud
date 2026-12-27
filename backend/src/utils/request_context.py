from __future__ import annotations

import threading
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any


request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)
method_var: ContextVar[str | None] = ContextVar("method", default=None)
path_var: ContextVar[str | None] = ContextVar("path", default=None)
client_ip_var: ContextVar[str | None] = ContextVar("client_ip", default=None)

@dataclass
class DatabaseAttempts:
    """Request totals shared by worker threads, independent of nested traces."""

    attempts: int = 0
    failures: int = 0
    seconds: float = 0.0
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def record(self, elapsed: float, failed: bool) -> None:
        with self.lock:
            self.attempts += 1
            self.failures += int(failed)
            self.seconds += elapsed

    def fields(self) -> dict[str, int | float]:
        with self.lock:
            return {
                "db_attempts": self.attempts,
                "db_failures": self.failures,
                "db_http_ms": round(self.seconds * 1000, 2),
            }


database_attempts_var: ContextVar[DatabaseAttempts | None] = ContextVar(
    "database_attempts", default=None
)


# Per-request cache for immutable authorization decisions. Values are
# ProjectGrant or None; Any keeps this utility module independent from the
# authorization domain and avoids a circular import.
project_access_cache_var: ContextVar[dict[str, Any] | None] = ContextVar(
    "project_access_cache", default=None
)

# Per-request cache: key = org_id, value = EntitlementSnapshot. Collapses the
# repeated snapshot fetches that entitlement gates do within a single request.
entitlement_snapshot_cache_var: ContextVar[dict[str, Any] | None] = ContextVar(
    "entitlement_snapshot_cache", default=None
)


def patch_log_record_from_context(record: dict[str, Any]) -> None:
    """
    Loguru patcher: inject per-request contextvars into record["extra"].
    This runs for every log event (including intercepted stdlib logging).
    """
    extra = record.setdefault("extra", {})
    extra.setdefault("request_id", request_id_var.get())
    extra.setdefault("method", method_var.get())
    extra.setdefault("path", path_var.get())
    extra.setdefault("client_ip", client_ip_var.get())
