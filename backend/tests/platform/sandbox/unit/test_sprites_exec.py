"""Unit tests for Level 5 SpritesExecClient (TextChannel + raw ByteChannel + kill-on-close)."""

import json
from urllib.parse import parse_qs, urlsplit

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.integrations.sprites.exec import SpritesExecClient
from src.platform.sandbox.integrations.sprites.streams import open_service_stream


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "service,expected_script",
    [
        ("screen", "/opt/puppyone-agent/desktop-relay.mjs"),
        ("screen_signal", "/opt/puppyone-agent/desktop-signal-relay.mjs"),
    ],
)
async def test_byte_channel_streams_raw_non_utf8_bytes_and_kills_session_on_close(
    service, expected_script
):
    raw_in = b"\xff\x00\xfe\x80RFB 003.008\n" + bytes(range(256))
    raw_out = b"\x80\x81\xff\x00binary-frame-payload"
    received = bytearray()
    killed: list[tuple[str, str]] = []

    async def server(socket):
        query = parse_qs(urlsplit(socket.request.path).query)
        assert query["cmd"] == ["node", expected_script]
        assert socket.request.headers["Authorization"] == "Bearer test-token"
        assert socket.request.headers["Sprites-Api-Version"] == "2026-12-01"
        await socket.send(json.dumps({"type": "session_info", "session_id": "sess-42", "tty": False}))
        await socket.send(b"\x01" + raw_out[:7])
        await socket.send(b"\x02stderr ignored")
        await socket.send(b"\x01" + raw_out[7:])
        async for message in socket:
            if isinstance(message, bytes) and message and message[0] == 0:
                received.extend(message[1:])
                if len(received) >= len(raw_in):
                    await socket.send(b"\x01" + bytes(received))

    async def kill_session(name: str, session_id: str) -> None:
        killed.append((name, session_id))

    async with serve(server, "127.0.0.1", 0) as listener:
        port = listener.sockets[0].getsockname()[1]

        async def connector(url, **options):
            parsed = urlsplit(url)
            return await connect(f"ws://127.0.0.1:{port}{parsed.path}?{parsed.query}", **options)

        exec_client = SpritesExecClient(
            "test-token",
            api_version="2026-12-01",
            connector=connector,
            kill_session=kill_session,
        )
        resource = {"provider": "sprites", "resource_id": "pw-" + "a" * 32}
        stream = await open_service_stream(exec_client, resource, service)
        try:
            got = bytearray()
            while len(got) < len(raw_out):
                got.extend(await stream.read(5))
            assert bytes(got) == raw_out

            await stream.write(raw_in)
            echoed = bytearray()
            while len(echoed) < len(raw_in):
                echoed.extend(await stream.read(128))
            assert bytes(echoed) == raw_in
        finally:
            await stream.close()

    assert killed == [("pw-" + "a" * 32, "sess-42")]


@pytest.mark.asyncio
async def test_unsupported_stream_service_raises_value_error():
    exec_client = SpritesExecClient("test-token")
    with pytest.raises(ValueError, match="Unsupported Sprites stream service"):
        await open_service_stream(
            exec_client, {"provider": "sprites", "resource_id": "pw-" + "b" * 32}, "unknown"
        )


@pytest.mark.asyncio
async def test_text_exec_closed_without_exit_kills_remote_session():
    killed: list[tuple[str, str]] = []

    async def server(socket):
        await socket.send(json.dumps({"type": "session_info", "session_id": "sess-99", "tty": False}))
        await socket.recv()
        await socket.close()

    async def kill_session(name: str, session_id: str) -> None:
        killed.append((name, session_id))

    async with serve(server, "127.0.0.1", 0) as listener:
        port = listener.sockets[0].getsockname()[1]

        async def connector(url, **options):
            return await connect(f"ws://127.0.0.1:{port}", **options)

        exec_client = SpritesExecClient("tok", connector=connector, kill_session=kill_session)
        with pytest.raises(WorkerDisconnected, match="exit"):
            await exec_client.execute("pw-" + "c" * 32, ["echo", "hi"])
    assert killed == [("pw-" + "c" * 32, "sess-99")]


@pytest.mark.asyncio
async def test_text_exec_socket_closed_mid_send_raises_worker_disconnected():
    async def server(socket):
        await socket.send(json.dumps({"type": "session_info", "session_id": "sess-100", "tty": False}))
        await socket.close()

    async with serve(server, "127.0.0.1", 0) as listener:
        port = listener.sockets[0].getsockname()[1]

        async def connector(url, **options):
            return await connect(f"ws://127.0.0.1:{port}", **options)

        exec_client = SpritesExecClient("tok", connector=connector)
        with pytest.raises(WorkerDisconnected):
            await exec_client.execute("pw-" + "d" * 32, ["cat"], data=b"x" * (512 * 1024))


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [0, 1, None])
async def test_command_finishing_before_stdin_eof_requires_a_successful_exit(status):
    from websockets.exceptions import ConnectionClosedOK
    from websockets.frames import Close

    class ClosedPeer:
        async def send(self, message):
            assert message == b"\x04"
            raise ConnectionClosedOK(Close(1000, ""), Close(1000, ""), True)

        async def __aiter__(self):
            yield b"\x01complete"
            if status is not None:
                yield bytes([3, status])

        async def close(self):
            pass

    async def connector(url, **options):
        return ClosedPeer()

    client = SpritesExecClient("tok", connector=connector)
    command = client.execute("pw-" + "e" * 32, ["true"])
    if status == 0:
        assert await command == "complete"
    else:
        with pytest.raises(WorkerDisconnected):
            await command
