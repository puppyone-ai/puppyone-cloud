"""Reserve before sending ready; commit on heartbeat. Never downgrade on Redis errors."""

import time
from contextlib import asynccontextmanager
from uuid import uuid4

from src.config import settings

from .tunnel_auth import CLOCK_SKEW_SECONDS, ComputerTunnelClaims, consume_boot_token

# Pending and committed claims both expire with the signed token. Only the
# socket holding a pending reservation may release it when delivery fails.
_RELEASE = """
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
"""
_pending: set[str] = set()


@asynccontextmanager
async def reserve_boot(claims: ComputerTunnelClaims):
    token_id = claims.token_id
    url = settings.NOTIFICATIONS_REDIS_URL
    if not url:
        if settings.APP_ENV not in {"development", "test"} or token_id in _pending:
            raise ValueError("Boot reservation unavailable")
        from .tunnel_auth import is_boot_token_consumed

        if is_boot_token_consumed(token_id):
            raise ValueError("Boot already redeemed")
        _pending.add(token_id)
        try:
            yield lambda: consume_boot_token(claims)
        finally:
            _pending.discard(token_id)
        return

    import redis.asyncio as redis

    key = f"puppyone:computers:boot:{token_id}"
    owner = uuid4().hex
    ttl = max(1, claims.expires_at + CLOCK_SKEW_SECONDS + 1 - int(time.time()))
    async with redis.from_url(url, socket_timeout=3, socket_connect_timeout=3) as client:
        if not await client.set(key, owner, nx=True, ex=ttl):
            raise ValueError("Boot already reserved")
        committed = False

        def commit() -> bool:
            nonlocal committed
            committed = True
            return consume_boot_token(claims)

        try:
            yield commit
        finally:
            if not committed:
                await client.eval(_RELEASE, 1, key, owner)
