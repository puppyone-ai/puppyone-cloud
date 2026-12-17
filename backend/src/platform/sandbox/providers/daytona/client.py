"""Daytona Windows control plane, not a registered runtime provider.

https://www.daytona.io/docs/en/windows-sandboxes.md
https://www.daytona.io/docs/openapi.json
"""

import json
import re
from typing import Self

import httpx

_WINDOWS_SNAPSHOTS = ("windows-small", "windows-medium", "windows-large")
_IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")


class DaytonaError(RuntimeError):
    """Safe to report: never forward provider bodies, headers or exception messages."""

    def __init__(
        self, message: str, status_code: int | None = None, sandbox_id: str | None = None
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        # Set when Daytona accepted a mutation we then refused: the caller must clean it up.
        self.sandbox_id = sandbox_id


def _field(data: object, key: str) -> str:
    value = data.get(key) if isinstance(data, dict) else None
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise DaytonaError("Invalid Daytona response field: " + key)
    return value


def _identifier(value: str) -> str:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise ValueError("Invalid Daytona identifier")
    return value


class DaytonaClient:
    """Synchronous API client. Never retry a mutation or assume an accepted state is final."""

    def __init__(self, *, api_key: str, transport: httpx.BaseTransport | None = None) -> None:
        if not isinstance(api_key, str) or not re.fullmatch(r"[!-~]+", api_key):
            raise ValueError("A Daytona API key is required")
        self._http = httpx.Client(
            base_url="https://app.daytona.io/api/",
            headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
            timeout=httpx.Timeout(20, connect=5),
            follow_redirects=False,
            trust_env=False,
            transport=transport,
        )

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def _request(self, method: str, path: str, body: dict | None = None) -> object:
        try:
            with self._http.stream(method, path, json=body) as response:
                if not response.is_success:
                    status = response.status_code
                    raise DaytonaError(f"Daytona request rejected (HTTP {status})", status)
                raw = bytearray()
                for chunk in response.iter_bytes():
                    if len(raw) + len(chunk) > 1024 * 1024:
                        raise DaytonaError("Daytona response exceeded size limit")
                    raw.extend(chunk)
                return json.loads(raw)
        except httpx.TimeoutException:
            raise DaytonaError("Daytona request timed out") from None
        except (httpx.RequestError, httpx.InvalidURL):
            raise DaytonaError("Daytona transport failed") from None
        except (ValueError, RecursionError):
            raise DaytonaError("Invalid Daytona JSON response") from None

    def probe_windows(self) -> dict[str, object]:
        """GET only. Visibility does not establish write permission or available capacity."""
        org = _field(self._request("GET", "api-keys/current"), "organizationId")
        classes = self._request("GET", f"organizations/{org}/available-sandbox-classes")
        if not isinstance(classes, list):
            raise DaytonaError("Invalid Daytona sandbox classes")
        regions = {
            _field(item, "regionId")
            for item in classes
            if _field(item, "sandboxClass") == "windows"
        }
        snapshots = {}
        for name in _WINDOWS_SNAPSHOTS:
            try:
                snapshot = self._request("GET", f"snapshots/{name}")
            except DaytonaError as exc:
                if exc.status_code != 404:
                    raise
                snapshots[name] = "not_found"
                continue
            if (
                not isinstance(snapshot, dict)
                or snapshot.get("name") != name
                or snapshot.get("sandboxClass", "windows") != "windows"
            ):
                raise DaytonaError("Unexpected Daytona Windows snapshot")
            snapshots[name] = _field(snapshot, "state")
        return {"windows_regions": sorted(regions), "snapshots": snapshots}

    def _sandbox(self, method: str, path: str, body: dict | None = None) -> dict[str, str]:
        data = self._request(method, path, body)
        if not isinstance(data, dict):
            raise DaytonaError("Unexpected Daytona sandbox")
        sandbox_id = _field(data, "id")
        if data.get("sandboxClass", "windows") != "windows":
            raise DaytonaError("Unexpected Daytona sandbox", sandbox_id=sandbox_id)
        return {
            "id": sandbox_id,
            "state": _field(data, "state") if "state" in data else "unknown",
        }

    def create_windows(
        self, *, name: str, snapshot: str, target: str, ttl_minutes: int
    ) -> dict[str, str]:
        """Create a private sandbox with a hard lifetime. Reconcile by name after timeouts."""
        if snapshot not in _WINDOWS_SNAPSHOTS:
            raise ValueError("A default Daytona Windows snapshot is required")
        if type(ttl_minutes) is not int or ttl_minutes <= 0:
            raise ValueError("Daytona wall-clock TTL must be a positive number of minutes")
        return self._sandbox(
            "POST",
            "sandbox",
            {
                "name": _identifier(name),
                "snapshot": snapshot,
                "target": _identifier(target),
                "public": False,
                "ttlMinutes": ttl_minutes,
            },
        )

    def get(self, sandbox_id: str) -> dict[str, str]:
        return self._sandbox("GET", f"sandbox/{_identifier(sandbox_id)}")

    def pause(self, sandbox_id: str) -> dict[str, str]:
        return self._sandbox("POST", f"sandbox/{_identifier(sandbox_id)}/pause")

    def resume(self, sandbox_id: str) -> dict[str, str]:
        return self._sandbox("POST", f"sandbox/{_identifier(sandbox_id)}/start")

    def stop(self, sandbox_id: str) -> dict[str, str]:
        return self._sandbox("POST", f"sandbox/{_identifier(sandbox_id)}/stop")

    def delete(self, sandbox_id: str) -> dict[str, str]:
        return self._sandbox("DELETE", f"sandbox/{_identifier(sandbox_id)}")
