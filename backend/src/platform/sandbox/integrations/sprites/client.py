"""Bounded async HTTP REST + NDJSON client for Fly Sprites.

Handles bearer authentication, ``Sprites-Api-Version`` version pinning, bounded
body reads, HTTP 429 exponential backoff, and full NDJSON stream inspection
(Sprites 2 write operations can return HTTP 200 with a terminal error frame).
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost, WorkspaceUnavailable

API_BASE = "https://api.sprites.dev"
DEFAULT_API_VERSION = "2026-12-01"
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
DEFAULT_REQUEST_TIMEOUT_S = 60.0
CAPACITY_TOKENS = (
    "running_limit",
    "warm_limit",
    "max sprites",
    "capacity",
    "rate_limit",
    "rate limit",
    "too many",
    "quota",
)


def _is_capacity_text(text: str) -> bool:
    lowered = text.lower()
    return any(token in lowered for token in CAPACITY_TOKENS)


def _retry_after_seconds(headers: httpx.Headers, attempt: int, backoff_base: float) -> float:
    raw = headers.get("retry-after")
    if raw:
        try:
            parsed = float(raw.strip())
            if parsed >= 0:
                return min(parsed, 10.0)
        except ValueError:
            pass
    return min(backoff_base * (2**attempt), 8.0)


def parse_ndjson_events(
    raw_bytes: bytes, *, missing_id: str | None = None
) -> list[dict[str, Any]]:
    """Parse every line of an NDJSON stream and raise if any event reports an error."""
    events: list[dict[str, Any]] = []
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raise WorkerDisconnected("Invalid Sprites management stream encoding") from None
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            event = json.loads(stripped)
        except ValueError:
            raise WorkerDisconnected("Invalid Sprites management stream frame") from None
        if not isinstance(event, dict):
            raise WorkerDisconnected("Invalid Sprites management stream event")
        events.append(event)
        event_type = str(event.get("type") or "").lower()
        error_field = event.get("error")
        if event_type == "error" or error_field:
            # Repeated revocation can report an absent grant inside an HTTP 200
            # stream. Only accept a typed miss for the exact requested resource.
            if (
                missing_id
                and isinstance(error_field, dict)
                and error_field.get("code") == "not_found"
                and isinstance(error_field.get("details"), dict)
                and error_field["details"].get("id") == missing_id
            ):
                events.pop()
                continue
            detail = " ".join(
                str(part)
                for part in (
                    error_field,
                    event.get("code"),
                    event.get("message"),
                )
                if part
            )
            if _is_capacity_text(detail):
                raise WorkspaceUnavailable("workbench_provider_capacity", retryable=True)
            raise WorkerDisconnected("Sprites streamed operation failed")
    return events


class SpritesApiClient:
    """Bounded REST transport. Only versioned adapters send the API version header."""

    def __init__(
        self,
        token: str,
        *,
        api_version: str = DEFAULT_API_VERSION,
        base_url: str = API_BASE,
        client: httpx.AsyncClient | None = None,
        max_retries: int = 3,
        backoff_base: float = 0.25,
        request_timeout: float = DEFAULT_REQUEST_TIMEOUT_S,
    ) -> None:
        self.token = token
        self.api_version = (api_version or "").strip()
        self.base_url = base_url.rstrip("/")
        self.client = client
        self.owns_client = client is None
        self.max_retries = max(0, int(max_retries))
        self.backoff_base = max(0.0, float(backoff_base))
        self.request_timeout = float(request_timeout)

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self.token}"}
        if self.api_version:
            headers["Sprites-Api-Version"] = self.api_version
        if extra:
            headers.update(extra)
        return headers

    def _ensure_client(self) -> httpx.AsyncClient:
        if self.client is None:
            self.client = httpx.AsyncClient(timeout=30.0, trust_env=False)
        return self.client

    async def request(
        self,
        method: str,
        path: str,
        *,
        missing: bool = False,
        gone_code: str | None = None,
        stream: bool = False,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
        **kwargs: Any,
    ) -> Any:
        if not self.token:
            raise WorkspaceUnavailable("workbench_provider_not_configured")
        client = self._ensure_client()
        url = self.base_url + path
        req_headers = self._headers(headers)
        effective_timeout = self.request_timeout if timeout is None else float(timeout)
        # OCI pulls can be silent for longer than the client's 30s read timeout.
        # Keep connect/write/pool limits and bound the whole call with asyncio below.
        if timeout is not None:
            limits = httpx.Timeout(client.timeout)
            limits.read = effective_timeout
            kwargs["timeout"] = limits

        for attempt in range(self.max_retries + 1):
            try:
                async with (
                    asyncio.timeout(effective_timeout),
                    client.stream(method, url, headers=req_headers, **kwargs) as response,
                ):
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(body) + len(chunk) > MAX_RESPONSE_BYTES:
                            raise WorkerDisconnected("Sprites management response exceeded limit")
                        body.extend(chunk)
                    status_code = response.status_code
                    resp_headers = response.headers
            except (httpx.RequestError, TimeoutError):
                if attempt < self.max_retries and method.upper() == "GET":
                    await asyncio.sleep(min(self.backoff_base * (2**attempt), 4.0))
                    continue
                raise WorkerDisconnected("Sprites management request failed") from None

            if status_code == 410 and gone_code:
                try:
                    payload = json.loads(body)
                except (ValueError, UnicodeError):
                    payload = None
                error = payload.get("error") if isinstance(payload, dict) else None
                if isinstance(error, dict) and error.get("code") == gone_code:
                    return None
            if status_code == 404:
                if missing:
                    return None
                raise WorkerLost("Sprite resource no longer exists")
            if status_code in {401, 403}:
                raise WorkspaceUnavailable("workbench_provider_authentication")
            if status_code == 409:
                raise FileExistsError("Sprites resource already exists")
            if status_code == 429:
                if attempt < self.max_retries and method.upper() == "GET":
                    await asyncio.sleep(
                        _retry_after_seconds(resp_headers, attempt, self.backoff_base)
                    )
                    continue
                raise WorkspaceUnavailable("workbench_provider_capacity", retryable=True)
            if status_code >= 500:
                if attempt < self.max_retries and method.upper() == "GET":
                    await asyncio.sleep(min(self.backoff_base * (2**attempt), 4.0))
                    continue
                raise WorkspaceUnavailable("workbench_connection_unavailable", retryable=True)
            if not (200 <= status_code < 300):
                body_text = bytes(body[:1024]).decode("utf-8", errors="ignore")
                if status_code == 422 and _is_capacity_text(body_text):
                    raise WorkspaceUnavailable("workbench_provider_capacity", retryable=True)
                raise WorkerDisconnected(f"Sprites request rejected ({status_code})")

            content_type = (resp_headers.get("content-type") or "").lower()
            is_ndjson = stream or "application/x-ndjson" in content_type or "ndjson" in content_type
            raw_bytes = bytes(body)
            missing_id = path.rsplit("/", 1)[-1] if missing and method.upper() == "DELETE" else None
            if is_ndjson:
                events = parse_ndjson_events(raw_bytes, missing_id=missing_id)
                return events if events else None
            if not raw_bytes:
                return None
            try:
                return json.loads(raw_bytes)
            except (ValueError, UnicodeError):
                # Some Sprites 2 endpoints stream NDJSON without a dedicated header.
                if b"\n" in raw_bytes.strip():
                    return parse_ndjson_events(raw_bytes, missing_id=missing_id)
                raise WorkerDisconnected("Invalid Sprites management response") from None

        raise WorkspaceUnavailable("workbench_connection_unavailable", retryable=True)

    async def close(self) -> None:
        if self.owns_client and self.client is not None:
            await self.client.aclose()
            self.client = None
