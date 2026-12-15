"""The delivery boundary is the inbound Slack question, not the session."""

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from src.platform.chat_apps import gateway
from src.platform.chat_apps.repository import StaleFence


def claim():
    return {
        "reply": dict(id="r", fence=1, inbox_id="i", run_id="host-run-1", thread_id="t", payload={}),
        "conversation": dict(id="c", project_id="p", platform="slack", external_chat_id="C1",
                             owner_user_id="owner", state="active", enabled=True, chat_kind="group"),
        "thread": dict(id="t", agent_session_id="s"),
        "inbox": dict(id="i", kind="question", platform="slack", conversation_id="c", thread_id="t",
                      run_id="host-run-1", external_chat_id="C1"),
    }


def gateway_with_mocks():
    gw = gateway.Gateway(None, None, {"slack": AsyncMock()})
    gw._save = AsyncMock()
    gw._call_agent = AsyncMock()
    return gw


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["legacy", "missing", "different_run", "other_channel", "revoked"])
async def test_untrusted_reply_never_even_reads_the_host(bad):
    gw = gateway_with_mocks()
    job = claim()
    if bad == "legacy":
        job["reply"]["payload"]["origin"] = "ade"
    elif bad == "missing":
        job["inbox"] = None
    elif bad == "different_run":
        job["inbox"]["run_id"] = "another"
    elif bad == "other_channel":
        job["inbox"]["external_chat_id"] = "C2"
    else:
        job["conversation"]["enabled"] = False
    await gw._relay(job)
    gw._save.assert_awaited_once_with(job["reply"], state="abandoned", release=True)
    gw._call_agent.assert_not_called()
    gw.platforms["slack"].send.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("status, retry", [(503, True), (429, True), (403, False), (404, False)])
async def test_only_retry_the_snapshot_not_the_submission(status, retry):
    gw = gateway_with_mocks()
    job = claim()
    gw._call_agent.side_effect = HTTPException(status, {"code": "offline"})
    await gw._relay(job)
    assert gw._call_agent.await_args.args[0] == "snapshot"
    saved = gw._save.await_args.kwargs
    assert saved["release"]
    if retry:
        assert saved["next_attempt_at"] and saved["payload"]["host_read_failures"] == 1
        assert "state" not in saved
    else:
        assert saved["state"] == "abandoned"


@pytest.mark.asyncio
async def test_lost_fence_cancels_pending_work(monkeypatch):
    monkeypatch.setattr(gateway, "LEASE_SECONDS", 0.03)
    gw = gateway_with_mocks()
    gw._db = AsyncMock(side_effect=StaleFence())
    stopped = asyncio.Event()

    async def cold_start():
        try:
            await asyncio.sleep(5)
        finally:
            stopped.set()

    with pytest.raises(StaleFence):
        await gw._while_leased("inbox", {"id": "i", "fence": 3}, cold_start())
    assert stopped.is_set()
    gw._db.assert_awaited_once_with("renew_lease", kind="inbox", id="i", fence=3, lease_seconds=0.03)
