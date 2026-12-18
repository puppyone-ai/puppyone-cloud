"""Bounded async Sprites 2 WebSocket exec channels (text + raw binary).

Sprites 2 non-TTY WebSocket exec framing:
- Text frames: JSON control messages (`session_info`, `exit`, `error`).
- Binary frames: first byte selects stream:
    0x00 = stdin (client -> sprite)
    0x04 = stdin EOF (client -> sprite)
    0x01 = stdout (sprite -> client)
    0x02 = stderr (sprite -> client)
    0x03 = exit status (sprite -> client, 1 status byte)

IMPORTANT: On Sprites 2, disconnecting a WebSocket does NOT terminate the
remote exec session, and each Sprite allows at most 32 concurrent exec sessions.
Both ``TextExecChannel`` and ``ByteExecChannel`` track ``session_id`` and kill
unfinished remote sessions on close.
"""

from __future__ import annotations

import asyncio
import codecs
import json
from collections.abc import Awaitable, Callable
from contextlib import suppress
from urllib.parse import quote, urlencode

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.port import RuntimeStream

WS_BASE = "wss://api.sprites.dev"
CHUNK_SIZE = 64 * 1024
STREAM_STDIN = 0
STREAM_STDOUT = 1
STREAM_STDERR = 2
STREAM_EXIT = 3
STREAM_EOF = 4


class TextExecChannel:
    """UTF-8 line/chunk streaming exec channel for JSON control and file services."""

    def __init__(self, socket) -> None:
        self.socket = socket
        self.session_id: str | None = None
        self.exited = False

    async def send(self, data: bytes) -> None:
        for offset in range(0, len(data), CHUNK_SIZE):
            await self.socket.send(bytes([STREAM_STDIN]) + data[offset : offset + CHUNK_SIZE])

    async def eof(self) -> None:
        await self.socket.send(bytes([STREAM_EOF]))

    async def read(self, output: Callable[[str], Awaitable[None]]) -> int:
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            async for message in self.socket:
                if isinstance(message, str):
                    frame = json.loads(message)
                    msg_type = frame.get("type")
                    if msg_type == "session_info":
                        if frame.get("tty"):
                            raise WorkerDisconnected("Unexpected Sprites terminal mode")
                        self.session_id = str(frame["session_id"])
                    elif msg_type == "exit":
                        self.exited = True
                        tail = decoder.decode(b"", final=True)
                        if tail:
                            await output(tail)
                        return int(frame["exit_code"])
                    elif msg_type == "error":
                        raise WorkerDisconnected("Sprites exec failed")
                elif message:
                    stream, payload = message[0], message[1:]
                    if stream == STREAM_STDOUT:
                        text = decoder.decode(payload)
                        if text:
                            await output(text)
                    elif stream == STREAM_EXIT:
                        if len(payload) != 1:
                            raise WorkerDisconnected("Invalid Sprites exit frame")
                        self.exited = True
                        tail = decoder.decode(b"", final=True)
                        if tail:
                            await output(tail)
                        return payload[0]
                    elif stream != STREAM_STDERR:
                        raise WorkerDisconnected("Invalid Sprites stream")
        except WorkerDisconnected:
            raise
        except Exception:
            raise WorkerDisconnected("Sprites exec connection failed") from None
        raise WorkerDisconnected("Sprites connection closed without exit status")

    async def close(self) -> None:
        with suppress(Exception):
            await self.socket.close()


class ByteExecChannel:
    """Raw un-decoded byte exec channel for VNC (`screen`) and WebRTC signaling.

    Never UTF-8 decodes stdout bytes. Closing this channel always closes the
    WebSocket and invokes ``kill_callback`` to free the Sprites exec slot.
    """

    def __init__(
        self,
        socket,
        *,
        kill_callback: Callable[[str], Awaitable[None]] | None = None,
        queue_maxsize: int = 128,
    ) -> None:
        self.socket = socket
        self._kill_callback = kill_callback
        self.session_id: str | None = None
        self.exited = False
        self.exit_code: int | None = None
        self._queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=queue_maxsize)
        self._buffer = bytearray()
        self._eof = False
        self._closed = False
        self._error: Exception | None = None
        self._reader_task: asyncio.Task[None] = asyncio.create_task(self._pump())

    async def _pump(self) -> None:
        try:
            async for message in self.socket:
                if isinstance(message, str):
                    frame = json.loads(message)
                    msg_type = frame.get("type")
                    if msg_type == "session_info":
                        if frame.get("tty"):
                            self._error = WorkerDisconnected("Unexpected Sprites terminal mode")
                            break
                        self.session_id = str(frame["session_id"])
                    elif msg_type == "exit":
                        self.exited = True
                        self.exit_code = int(frame.get("exit_code", 0))
                        break
                    elif msg_type == "error":
                        self._error = WorkerDisconnected("Sprites exec stream failed")
                        break
                elif message:
                    stream, payload = message[0], message[1:]
                    if stream == STREAM_STDOUT:
                        if payload:
                            await self._queue.put(bytes(payload))
                    elif stream == STREAM_EXIT:
                        if len(payload) != 1:
                            self._error = WorkerDisconnected("Invalid Sprites exit frame")
                            break
                        self.exited = True
                        self.exit_code = payload[0]
                        break
                    elif stream != STREAM_STDERR:
                        self._error = WorkerDisconnected("Invalid Sprites stream")
                        break
        except asyncio.CancelledError:
            raise
        except Exception:
            self._error = WorkerDisconnected("Sprites binary stream failed")
        finally:
            await self._queue.put(None)

    async def read(self, limit: int = 65536) -> bytes:
        if self._buffer:
            take = bytes(self._buffer[:limit])
            del self._buffer[:limit]
            return take
        if self._eof:
            return b""
        chunk = await self._queue.get()
        if chunk is None:
            self._eof = True
            return b""
        if len(chunk) <= limit:
            return chunk
        self._buffer.extend(chunk[limit:])
        return chunk[:limit]

    async def write(self, data: bytes) -> None:
        if self._closed:
            raise ConnectionResetError("Sprites binary stream is closed")
        if not data:
            return
        for offset in range(0, len(data), CHUNK_SIZE):
            await self.socket.send(bytes([STREAM_STDIN]) + data[offset : offset + CHUNK_SIZE])

    async def eof(self) -> None:
        if not self._closed:
            with suppress(Exception):
                await self.socket.send(bytes([STREAM_EOF]))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        with suppress(Exception):
            await self.socket.close()
        self._reader_task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await self._reader_task
        if self.session_id and not self.exited and self._kill_callback is not None:
            with suppress(Exception):
                await self._kill_callback(self.session_id)

    def as_runtime_stream(self) -> RuntimeStream:
        class _ReaderAdapter:
            def __init__(self, inner: ByteExecChannel) -> None:
                self._inner = inner

            async def read(self, limit: int = 65536) -> bytes:
                return await self._inner.read(limit)

        class _WriterAdapter:
            def __init__(self, inner: ByteExecChannel) -> None:
                self._inner = inner
                self._pending = bytearray()

            def write(self, data: bytes) -> None:
                self._pending.extend(data)

            async def drain(self) -> None:
                if not self._pending:
                    return
                payload = bytes(self._pending)
                self._pending.clear()
                await self._inner.write(payload)

        return RuntimeStream(_ReaderAdapter(self), _WriterAdapter(self), self.close)


class SpritesExecClient:
    """WebSocket exec opener and bounded command executor for Sprites 2."""

    def __init__(
        self,
        token: str,
        *,
        api_version: str = "",
        ws_base: str = WS_BASE,
        connector=connect,
        kill_session: Callable[[str, str], Awaitable[None]] | None = None,
    ) -> None:
        self.token = token
        self.api_version = (api_version or "").strip()
        self.ws_base = ws_base.rstrip("/")
        self.connector = connector
        self._kill_session = kill_session

    def _headers(self) -> dict[str, str]:
        if not self.token:
            raise ValueError("Missing Sprites credential")
        headers = {"Authorization": f"Bearer {self.token}"}
        if self.api_version:
            headers["Sprites-Api-Version"] = self.api_version
        return headers

    def _exec_url(
        self,
        name: str,
        command: list[str],
        *,
        directory: str = "/",
        env: dict[str, str] | None = None,
    ) -> str:
        params: list[tuple[str, str]] = [("cmd", value) for value in command]
        params += [("path", command[0]), ("stdin", "true"), ("dir", directory)]
        if env:
            for key, value in env.items():
                params.append(("env", f"{key}={value}"))
        return f"{self.ws_base}/v1/sprites/{quote(name, safe='')}/exec?{urlencode(params)}"

    async def _connect_socket(
        self,
        name: str,
        command: list[str],
        *,
        directory: str = "/",
        env: dict[str, str] | None = None,
    ):
        url = self._exec_url(name, command, directory=directory, env=env)
        try:
            return await self.connector(
                url,
                additional_headers=self._headers(),
                proxy=None,
                open_timeout=30,
                close_timeout=1,
                ping_interval=15,
                ping_timeout=45,
                max_size=10 * 1024 * 1024,
            )
        except Exception:
            raise WorkerDisconnected("Sprites exec could not connect") from None

    async def open_text(
        self,
        name: str,
        command: list[str],
        *,
        directory: str = "/",
        env: dict[str, str] | None = None,
    ) -> TextExecChannel:
        socket = await self._connect_socket(name, command, directory=directory, env=env)
        return TextExecChannel(socket)

    async def open_bytes(
        self,
        name: str,
        command: list[str],
        *,
        directory: str = "/",
        env: dict[str, str] | None = None,
    ) -> ByteExecChannel:
        socket = await self._connect_socket(name, command, directory=directory, env=env)

        async def _kill(session_id: str) -> None:
            if self._kill_session is not None:
                await self._kill_session(name, session_id)

        return ByteExecChannel(socket, kill_callback=_kill)

    async def finish(self, name: str, channel: TextExecChannel) -> None:
        await channel.close()
        if channel.session_id and not channel.exited and self._kill_session is not None:
            with suppress(Exception):
                await self._kill_session(name, channel.session_id)

    async def execute(
        self,
        name: str,
        command: list[str],
        *,
        data: bytes = b"",
        timeout: float = 120.0,
        directory: str = "/",
        env: dict[str, str] | None = None,
    ) -> str:
        chunks: list[str] = []
        size = 0

        async def output(value: str) -> None:
            nonlocal size
            size += len(value.encode("utf-8"))
            if size > 1024 * 1024:
                raise WorkerDisconnected("Sprites command output exceeded limit")
            chunks.append(value)

        async with asyncio.timeout(timeout):
            channel = await self.open_text(name, command, directory=directory, env=env)
            reader = asyncio.create_task(channel.read(output))
            try:
                try:
                    if data:
                        await channel.send(data)
                    await channel.eof()
                except ConnectionClosed:
                    # A short command can finish before EOF reaches it. Consume
                    # the buffered exit frame, but never assume input was sent.
                    if data:
                        raise WorkerDisconnected("Sprites exec send failed") from None
                except WorkerDisconnected:
                    raise
                except Exception:
                    raise WorkerDisconnected("Sprites exec send failed") from None
                exit_code = await reader
                if exit_code != 0:
                    raise WorkerDisconnected("Sprites runtime command failed")
                return "".join(chunks)
            finally:
                try:
                    await self.finish(name, channel)
                finally:
                    reader.cancel()
                    await asyncio.gather(reader, return_exceptions=True)
