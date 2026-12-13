"""Transport faults after dispatch must leave the request ID recoverable."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from src.platform.hosts.agent_client import HostAgentClient, HostAgentError


@pytest.mark.parametrize(
    "line", ["not-json", "[]", '{"id":1,"result":[]}', '{"id":1,"error":"bad"}']
)
async def test_broken_reply_is_a_protocol_error(line):
    process = SimpleNamespace(
        stdin=SimpleNamespace(write=Mock(), drain=AsyncMock()),
        stdout=SimpleNamespace(readline=AsyncMock(return_value=line)),
    )
    with pytest.raises(HostAgentError) as raised:
        await HostAgentClient(process).capabilities()
    assert raised.value.code == "ProtocolError"


async def test_blocked_stdin_is_included_in_the_rpc_timeout():
    async def stall():
        await asyncio.sleep(0.15)

    process = SimpleNamespace(
        stdin=SimpleNamespace(write=Mock(), drain=stall),
        stdout=SimpleNamespace(readline=AsyncMock(return_value="")),
    )
    with pytest.raises(HostAgentError) as raised:
        await HostAgentClient(process, rpc_timeout=0.02).capabilities()
    assert raised.value.code == "Timeout"
