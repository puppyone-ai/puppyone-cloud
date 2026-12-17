"""Create-rate limiting and capacity guards for Fly Sprites 2."""

from __future__ import annotations

import asyncio
import time

from src.config import settings
from src.platform.sandbox.errors import WorkspaceUnavailable


class CreateRateLimiter:
    """Bounded in-process token bucket matching Sprites org per-minute create limits."""

    def __init__(self, per_minute: int | None = None) -> None:
        self._override = per_minute
        self._lock = asyncio.Lock()
        self._tokens: float | None = None
        self._last = time.monotonic()

    def _rate(self) -> int:
        raw = (
            self._override
            if self._override is not None
            else settings.CLOUD_AGENT_SPRITES_CREATE_PER_MINUTE
        )
        return max(1, int(raw or 10))

    async def acquire(self, *, timeout: float = 15.0) -> None:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            async with self._lock:
                rate = self._rate()
                now = time.monotonic()
                if self._tokens is None:
                    self._tokens = float(rate)
                else:
                    elapsed = max(0.0, now - self._last)
                    self._tokens = min(float(rate), self._tokens + elapsed * (rate / 60.0))
                self._last = now
                if self._tokens >= 1.0:
                    self._tokens -= 1.0
                    return
                wait_s = (1.0 - self._tokens) / (rate / 60.0)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise WorkspaceUnavailable("workbench_provider_capacity", retryable=True)
            await asyncio.sleep(min(wait_s, remaining, 1.0))


_LIMITERS: dict[tuple[str, str], CreateRateLimiter] = {}


def create_rate_limiter(provider: str, target: str) -> CreateRateLimiter:
    key = (provider, target)
    if key not in _LIMITERS:
        _LIMITERS[key] = CreateRateLimiter()
    return _LIMITERS[key]
