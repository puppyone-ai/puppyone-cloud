from types import SimpleNamespace
from uuid import uuid4

import pytest
import redis.asyncio as redis

from src.config import settings
from src.platform.sandbox.transport.boot_claim import reserve_boot
from src.platform.sandbox.transport.tunnel_auth import TOKEN_PURPOSE_BOOT


class Store:
    def __init__(self):
        self.values = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def set(self, key, value, nx, ex):
        assert nx and ex > 0
        if key in self.values:
            return False
        self.values[key] = value
        return True

    async def eval(self, script, count, key, owner):
        assert count == 1 and "del" in script
        if self.values.get(key) == owner:
            del self.values[key]


@pytest.mark.asyncio
async def test_reservation_rejects_races_but_allows_retry_before_ack(monkeypatch):
    store = Store()
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "redis://example.invalid")
    monkeypatch.setattr(redis, "from_url", lambda *args, **kwargs: store)
    claims = SimpleNamespace(
        token_id=uuid4().hex, expires_at=2000000000, purpose=TOKEN_PURPOSE_BOOT
    )
    async with reserve_boot(claims):
        with pytest.raises(ValueError):
            async with reserve_boot(claims):
                pytest.fail("concurrent ready")
    assert not store.values
    async with reserve_boot(claims) as commit:
        assert commit()
    assert len(store.values) == 1
    with pytest.raises(ValueError):
        async with reserve_boot(claims):
            pytest.fail("replay")


@pytest.mark.asyncio
async def test_configured_redis_outage_never_falls_back_to_local(monkeypatch):
    monkeypatch.setattr(settings, "NOTIFICATIONS_REDIS_URL", "redis://example.invalid")

    def unavailable(*args, **kwargs):
        raise ConnectionError

    monkeypatch.setattr(redis, "from_url", unavailable)
    with pytest.raises(ConnectionError):
        async with reserve_boot(SimpleNamespace(token_id=uuid4().hex, expires_at=2000000000)):
            pytest.fail("unprotected ready")
