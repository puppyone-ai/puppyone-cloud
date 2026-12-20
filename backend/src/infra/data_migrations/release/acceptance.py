"""Bounded authenticated acceptance on a newly created, owned test project."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import time
from collections.abc import Sequence
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote
from uuid import UUID, uuid4

import httpx

# What every run names its Project; nothing else in the Space is ever touched.
LEFTOVER_NAME = re.compile(r"Release acceptance [0-9a-f]{8}")
# Initial allocation budget for a first workspace (machine, volume, checkout).
WORKBENCH_START_SECONDS = 240
API_READY_SECONDS = 60
# The first turn on a new computer waits server-side for its Host to install and
# enroll (DEFAULT_HOST_WAIT_SECONDS, 120 s); the request must outlive that wait.
HOST_TURN_SECONDS = 180
HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
PATH_PARAM_RE = re.compile(r"\{[^/}]+\}")

# Phases owned by the sandbox provider (VM allocation, package install, boot, control channel).
PLATFORM_SLOW_PHASES = frozenset({"allocating", "connecting"})
# Phases owned by our application (queue pickup, Git clone/init, file-service handshake).
APPLICATION_PHASES = frozenset({"queued", "initializing", "checking_files"})
# Provider error codes that reflect upstream capacity/slowness rather than an application defect.
PLATFORM_SLOW_ERRORS = frozenset({"workbench_provider_capacity"})


class WorkbenchOpenError(RuntimeError):
    """Workbench opening failed with sanitized phase & classification diagnostics."""

    def __init__(self, message: str, *, diagnostics: dict):
        super().__init__(message)
        self.diagnostics = dict(diagnostics)


class WorkbenchOpenTimeoutError(TimeoutError):
    """Workbench opening exceeded its deadline with sanitized diagnostics."""

    def __init__(self, message: str, *, diagnostics: dict):
        super().__init__(message)
        self.diagnostics = dict(diagnostics)


class _LoginFormParser(HTMLParser):
    """Detect whether an HTML document renders a login form with credential input + submit."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._form_depth = 0
        self._form_has_login_input = False
        self._form_has_submit = False
        self.has_login_form = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attr_map = {k.lower(): (v or "").strip().lower() for k, v in attrs}
        if tag == "form":
            self._form_depth += 1
            if self._form_depth == 1:
                self._form_has_login_input = False
                self._form_has_submit = False
            return
        if self._form_depth == 0:
            return
        if tag == "input":
            input_type = attr_map.get("type", "text")
            autocomplete = attr_map.get("autocomplete", "")
            if input_type in {"email", "password"} or autocomplete in {
                "email",
                "username",
                "current-password",
            }:
                self._form_has_login_input = True
            elif input_type == "submit":
                self._form_has_submit = True
        elif tag == "button":
            button_type = attr_map.get("type", "submit")
            if button_type in {"", "submit"}:
                self._form_has_submit = True
        if self._form_has_login_input and self._form_has_submit:
            self.has_login_form = True

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "form" and self._form_depth > 0:
            self._form_depth -= 1
            if self._form_depth == 0:
                self._form_has_login_input = False
                self._form_has_submit = False


def _normalize_contract_path(path: str) -> str:
    clean = path.split("?", 1)[0].split("#", 1)[0].strip()
    if not clean.startswith("/"):
        clean = "/" + clean
    clean = PATH_PARAM_RE.sub("{param}", clean)
    if len(clean) > 1:
        clean = clean.rstrip("/")
    return clean


def _expand_openapi_paths(path: str, path_item: dict, operation: dict) -> list[str]:
    enum_values: dict[str, list[str]] = {}
    for container in (path_item, operation):
        for param in container.get("parameters", []) if isinstance(container, dict) else []:
            if not isinstance(param, dict) or param.get("in") != "path":
                continue
            name = param.get("name")
            schema = param.get("schema")
            if isinstance(name, str) and isinstance(schema, dict) and isinstance(schema.get("enum"), list):
                values = [str(v) for v in schema["enum"] if isinstance(v, (str, int))]
                if values:
                    enum_values[name] = values
    variants = [path]
    for name, values in enum_values.items():
        placeholder = "{" + name + "}"
        next_variants: list[str] = []
        for variant in variants:
            if placeholder in variant:
                next_variants.append(variant)
                for value in values:
                    next_variants.append(variant.replace(placeholder, value))
            else:
                next_variants.append(variant)
        variants = next_variants
    return [_normalize_contract_path(v) for v in variants]


def default_openapi_contract_paths(root: Path | None = None) -> list[Path]:
    """The current integration client and supported stable clients only."""
    repo_root = root if root is not None else Path(__file__).resolve().parents[5]
    architecture = repo_root / "backend" / "tests" / "architecture"
    # Keep the candidate mandatory even before the first release of this line.
    # Archived client contracts are historical records, never deployment inputs.
    return [
        architecture / "desktop-qubits.json",
        *sorted((architecture / "released_clients").glob("desktop-*.json")),
    ]


def accept_login_page(
    web_url: str, *, client: httpx.Client | None = None, timeout: float = 20.0
) -> dict:
    """Verify the deployed web app serves /login with HTTP 200 and a rendered login form."""
    if not isinstance(web_url, str) or not web_url.strip().startswith(("http://", "https://")):
        raise ValueError("Release web_url must be an http(s) URL")
    base = web_url.rstrip("/")
    if client is None:
        with httpx.Client(
            base_url=base, timeout=timeout, trust_env=False, follow_redirects=True
        ) as owned_client:
            response = owned_client.get("/login")
    else:
        response = client.get("/login", timeout=timeout)
    if response.status_code != 200:
        raise RuntimeError(f"Release login page HTTP {response.status_code}")
    content_type = (response.headers.get("content-type") or "").lower()
    if "text/html" not in content_type:
        raise RuntimeError("Release login page did not return HTML")
    parser = _LoginFormParser()
    parser.feed(response.text)
    parser.close()
    if not parser.has_login_form:
        raise RuntimeError("Release login page did not render a login form")
    return {"login_page_ok": True}


def accept_openapi_contracts(
    client: httpx.Client,
    manifests: Sequence[Path | str | dict],
    *,
    timeout: float = 20.0,
) -> dict:
    """Verify the deployed API's /openapi.json contains every endpoint in 4.1 / 4.3 manifests."""
    manifest_list = list(manifests)
    if not manifest_list:
        raise RuntimeError("No OpenAPI contract manifests configured for release acceptance")
    response = client.get("/openapi.json", timeout=timeout)
    if response.status_code != 200:
        raise RuntimeError(f"Release OpenAPI HTTP {response.status_code}")
    try:
        schema = response.json()
    except ValueError:
        raise RuntimeError("Release OpenAPI returned invalid JSON") from None
    paths = schema.get("paths") if isinstance(schema, dict) else None
    if not isinstance(paths, dict) or not paths:
        raise RuntimeError("Release OpenAPI schema contains no paths")

    available: set[tuple[str, str]] = set()
    for raw_path, path_item in paths.items():
        if not isinstance(path_item, dict):
            continue
        for raw_method, operation in path_item.items():
            method = raw_method.upper()
            if method not in HTTP_METHODS or not isinstance(operation, dict):
                continue
            for normalized in _expand_openapi_paths(raw_path, path_item, operation):
                available.add((method, normalized))

    checked: set[tuple[str, str]] = set()
    missing: list[str] = []
    for item in manifest_list:
        if isinstance(item, (Path, str)):
            path_obj = Path(item)
            label = path_obj.name
            try:
                data = json.loads(path_obj.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise RuntimeError(f"Invalid OpenAPI contract manifest {label}") from exc
        elif isinstance(item, dict):
            label = str(item.get("version") or "inline")
            data = item
        else:
            raise TypeError("OpenAPI contract manifest must be a Path, str, or dict")
        endpoints = data.get("endpoints") if isinstance(data, dict) else None
        if not isinstance(endpoints, list):
            raise RuntimeError(f"OpenAPI contract manifest {label} has no endpoints list")
        for entry in endpoints:
            if not isinstance(entry, dict):
                continue
            method = str(entry.get("method", "")).upper()
            raw_path = entry.get("path")
            if method not in HTTP_METHODS or not isinstance(raw_path, str) or not raw_path.strip():
                continue
            key = (method, _normalize_contract_path(raw_path))
            checked.add(key)
            if key not in available:
                missing.append(f"{label}: {key[0]} {key[1]}")

    if not checked:
        raise RuntimeError("OpenAPI contract manifests contain no HTTP endpoints")
    if missing:
        sample = ", ".join(missing[:10])
        suffix = f" (+{len(missing) - 10} more)" if len(missing) > 10 else ""
        raise RuntimeError(
            f"Deployed OpenAPI is missing {len(missing)} required client endpoint(s): {sample}{suffix}"
        )
    return {
        "openapi_contracts_verified": True,
        "openapi_manifests_checked": len(manifest_list),
        "openapi_endpoints_checked": len(checked),
    }


def classify_workbench_failure(
    *,
    timed_out: bool,
    phase: str | None,
    last_active_phase: str | None,
    error: str | None,
    pending: bool,
) -> tuple[str, str]:
    """Identify which step stalled and distinguish platform slowness from application errors."""
    if isinstance(phase, str) and phase and phase != "failed":
        stuck_phase = phase
    elif isinstance(last_active_phase, str) and last_active_phase:
        stuck_phase = last_active_phase
    elif isinstance(phase, str) and phase:
        stuck_phase = phase
    else:
        stuck_phase = "unknown"

    if error in PLATFORM_SLOW_ERRORS:
        return stuck_phase, "platform_slow"
    if (timed_out or error == "workbench_start_timeout") and stuck_phase in PLATFORM_SLOW_PHASES:
        return stuck_phase, "platform_slow"
    return stuck_phase, "application_error"


def wait_api_ready(client, *, timeout_seconds=API_READY_SECONDS, clock=time.monotonic, sleep=time.sleep):
    """Wait for the public edge, which may lag provider deployment success.

    Only this read-only probe retries. Login and business mutations retain
    their original failure behavior and are never submitted before readiness.
    """
    deadline = clock() + timeout_seconds
    while (remaining := deadline - clock()) > 0:
        try:
            response = client.get("/health", timeout=min(10, remaining))
        except httpx.TransportError:
            pass
        else:
            if response.status_code == 200:
                try:
                    body = response.json()
                except ValueError:
                    raise RuntimeError("Public API health returned invalid JSON") from None
                if not isinstance(body, dict) or body.get("status") != "ready":
                    raise RuntimeError("Public API health did not report ready")
                return
            if response.status_code not in {502, 503, 504}:
                raise RuntimeError(f"Public API readiness HTTP {response.status_code}")
        remaining = deadline - clock()
        if remaining > 0:
            sleep(min(2, remaining))
    raise TimeoutError("Public API did not become ready before acceptance")


def accept_billing_reads(call, org_id: str) -> dict:
    """Use the signed-in owner's normal read routes; never request a purchase."""
    catalog = call("GET", "/billing/catalog")
    endpoint = "/billing/organizations/" + quote(org_id, safe="")
    summary = call("GET", endpoint + "/summary")
    usage = call("GET", endpoint + "/usage")
    runtime = usage.get("runtime") or {}
    if (
        not isinstance(catalog.get("plans"), list) or not catalog["plans"]
        or summary.get("org_id") != org_id
        or not isinstance(summary.get("plan_id"), str) or not summary["plan_id"]
        or runtime.get("org_id") != org_id
        or any(type(runtime.get(key)) is not int
               for key in ("available_units", "reserved_units", "consumed_units"))
    ):
        raise RuntimeError("Release billing reads returned an incomplete account")
    return {"billing_catalog_read": True, "billing_summary_read": True, "billing_usage_read": True}


def remove_fixture(call, project_id: str, *, require_host: bool = False) -> None:
    """Release the temporary machine while its project binding is still readable.

    Use only the caller's own project-scoped computer, never a device catalog
    diff. If revocation fails, leave the named fixture discoverable for retry.
    A failed start may legitimately have no enrollment.
    """
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", project_id):
        raise RuntimeError("Invalid release project identifier")
    endpoint = f"/projects/{project_id}"
    status = call("GET", endpoint + "/agent-compute")
    if "personal_agent" not in status:
        raise RuntimeError("Missing acceptance computer status")
    computer = status["personal_agent"]
    device = (computer or {}).get("host_device_id")
    if device is not None:
        if computer.get("project_id") != project_id or computer.get("workbench_kind") not in {
            "project_host",
            "personal_agent",
        }:
            raise RuntimeError("Acceptance computer binding does not match the fixture")
        identity = UUID(str(device))
        response = call("DELETE", f"/hosts/devices/{identity}")
        if response.get("revoked") is not True:
            # A previous attempt may have revoked this exact device and then
            # lost the response or failed to delete the project.
            devices = call("GET", "/hosts").get("devices")
            if not isinstance(devices, list) or any(
                not item.get("id") or item["id"] == str(identity) for item in devices
            ):
                raise RuntimeError("Acceptance Host revocation was not confirmed")
    elif require_host:
        raise RuntimeError("Acceptance Host binding is missing after a successful turn")
    call("DELETE", endpoint)


def clear_leftovers(call, org_id: str) -> int:
    """Delete Projects an earlier run left behind in the acceptance Space.

    Each run deletes its own Project when it ends, but one that died before
    that would hold the place of a free Space (one Project) and fail every
    later release at creation. Releases of one environment are serialized, so
    no other run's live Project can match. Only this module's own names match.
    """
    listed = call("GET", "/projects/", params={"org_id": org_id, "include_access_counts": "false"})
    leftovers = [
        project["id"]
        for project in listed or []
        if project.get("org_id") == org_id and LEFTOVER_NAME.fullmatch(project.get("name") or "")
    ]
    for project_id in leftovers:
        remove_fixture(call, project_id)
    return len(leftovers)


def open_workbench(
    call,
    endpoint: str,
    *,
    clock=time.monotonic,
    timeout_seconds: float = WORKBENCH_START_SECONDS,
) -> dict:
    """Follow the Desktop's opening protocol: request, then long-poll status.

    The API only records the open intent (202 with a pending operation); the
    worker's sandbox module starts the machine. A failed or abandoned operation
    fails acceptance instead of waiting for the deadline, and records which
    step stalled plus whether the failure is platform slowness or an
    application error.
    """
    workspace = call("POST", endpoint, timeout=60)
    started = clock()
    deadline = started + timeout_seconds
    phases_observed: list[str] = []
    last_active_phase: str | None = None

    def observe(snapshot: dict | None) -> dict:
        nonlocal last_active_phase
        operation = (snapshot or {}).get("operation") or {}
        phase = operation.get("phase")
        if isinstance(phase, str) and phase:
            if not phases_observed or phases_observed[-1] != phase:
                phases_observed.append(phase)
            if phase != "failed":
                last_active_phase = phase
        return operation

    def build_diagnostics(*, timed_out: bool, snapshot: dict | None, operation: dict) -> dict:
        phase = operation.get("phase")
        error = operation.get("error")
        pending = bool(operation.get("pending"))
        stuck_phase, classification = classify_workbench_failure(
            timed_out=timed_out,
            phase=phase,
            last_active_phase=last_active_phase,
            error=error,
            pending=pending,
        )
        return {
            "stage": "workbench_open",
            "stuck_phase": stuck_phase,
            "failure_classification": classification,
            "workspace_state": (snapshot or {}).get("state"),
            "operation_phase": phase,
            "operation_error": error,
            "retryable": operation.get("retryable"),
            "elapsed_seconds": round(max(0.0, clock() - started), 3),
            "phases_observed": list(phases_observed),
        }

    while (workspace or {}).get("state") != "running":
        operation = observe(workspace)
        if operation.get("phase") == "failed" or operation.get("error"):
            diagnostics = build_diagnostics(timed_out=False, snapshot=workspace, operation=operation)
            raise WorkbenchOpenError(
                "Acceptance workspace failed to start "
                f"(stuck_phase={diagnostics['stuck_phase']}, "
                f"classification={diagnostics['failure_classification']}, "
                f"error={diagnostics['operation_error']})",
                diagnostics=diagnostics,
            )
        if not operation.get("pending"):
            diagnostics = build_diagnostics(timed_out=False, snapshot=workspace, operation=operation)
            raise WorkbenchOpenError(
                "Acceptance workspace open is not progressing "
                f"(stuck_phase={diagnostics['stuck_phase']}, "
                f"classification={diagnostics['failure_classification']})",
                diagnostics=diagnostics,
            )
        if clock() >= deadline:
            diagnostics = build_diagnostics(timed_out=True, snapshot=workspace, operation=operation)
            raise WorkbenchOpenTimeoutError(
                "Acceptance workspace did not start "
                f"(stuck_phase={diagnostics['stuck_phase']}, "
                f"classification={diagnostics['failure_classification']}, "
                f"elapsed_seconds={diagnostics['elapsed_seconds']})",
                diagnostics=diagnostics,
            )
        params: dict[str, object] = {"wait_seconds": 20}
        if last_active_phase:
            params["since_phase"] = last_active_phase
        workspace = call("GET", endpoint, params=params, timeout=60).get("workspace")
    observe(workspace)
    return workspace


def accept_workbench(call, project_id: str, published: str) -> tuple[dict, str]:
    """Exercise the Desktop's live-file path before declaring a release usable."""
    endpoint = f"/projects/{project_id}/workbench"
    # This GET must exist even before the user's first workspace is allocated.
    call("GET", endpoint)
    workspace = open_workbench(call, endpoint)
    if (
        workspace.get("project_id") != project_id
        or workspace.get("state") != "running"
        or not workspace.get("id")
        or not workspace.get("generation")
    ):
        raise RuntimeError("Acceptance workspace is not ready for this project")
    params = {"generation": workspace["generation"], "path": "release-check.md"}
    listing = call("GET", endpoint + "/files", params={**params, "path": ""})
    if not any(entry.get("name") == params["path"] for entry in listing.get("entries", [])):
        raise RuntimeError("Acceptance workspace did not receive the published file")
    original = call("GET", endpoint + "/file", params=params)
    if base64.b64decode(original["content_base64"], validate=True).decode() != published:
        raise RuntimeError("Acceptance workspace differs from the published file")
    edited = "live-" + uuid4().hex
    changed = call(
        "PUT",
        endpoint + "/file",
        params=params,
        json={
            "path": params["path"],
            "content_base64": base64.b64encode(edited.encode()).decode(),
            "expected_revision": original["revision"],
        },
    )
    saved = call("GET", endpoint + "/file", params=params)
    if base64.b64decode(saved["content_base64"], validate=True).decode() != edited or saved.get(
        "revision"
    ) != changed.get("revision"):
        raise RuntimeError("Acceptance live-file read differs from the saved edit")
    hosted = call("GET", f"/content/{project_id}/cat", params={"path": params["path"]})
    if hosted.get("content_text") != published:
        raise RuntimeError("Acceptance live edit unexpectedly changed the published file")
    return workspace, edited


def accept_chunked_upload(call, project_id: str, generation: str) -> dict:
    """Exercise the deployed file helper on the disposable acceptance computer."""
    endpoint = f"/projects/{project_id}/workbench"
    params = {"generation": generation}
    upload_id = str(uuid4())
    path = f"release-{upload_id}.bin"
    block = 4 * 1024 * 1024
    source = bytes(range(256)) * (block // 256) + uuid4().bytes
    revision = hashlib.sha256(source).hexdigest()
    for offset in (0, block):
        part = source[offset : offset + block]
        receipt = call(
            "PUT",
            endpoint + "/file",
            params=params,
            json={
                "upload_id": upload_id,
                "path": path,
                "offset": offset,
                "total_bytes": len(source),
                "content_base64": base64.b64encode(part).decode(),
            },
        )
        if receipt.get("size") != offset + len(part):
            raise RuntimeError("Chunked upload acknowledged the wrong byte count")
        if offset == 0:
            root = call("GET", endpoint + "/files", params={**params, "path": ""})
            if any(entry.get("name") == path for entry in root["entries"]):
                raise RuntimeError("Chunked upload exposed an incomplete file")
    if receipt.get("revision") != revision:
        raise RuntimeError("Chunked upload returned the wrong revision")
    saved = call("GET", endpoint + "/file", params={**params, "path": path})
    if base64.b64decode(saved["content_base64"], validate=True) != source:
        raise RuntimeError("Chunked upload readback differs from the source")
    # The outer acceptance also removes the entire fixture on any failure.
    call("POST", endpoint + "/files", params=params, json={"action": "remove", "path": path})
    return {"chunked_upload_verified": True, "chunked_upload_bytes": len(source)}


def accept(config: dict) -> dict:
    with httpx.Client(
        base_url=config["api_url"].rstrip("/"), timeout=45, trust_env=False
    ) as client:
        wait_api_ready(client)
        login_page = accept_login_page(config["web_url"]) if config.get("web_url") else {}
        openapi_contracts: dict = {}
        contract_manifests = config.get("openapi_contract_paths")
        if contract_manifests is not None:
            openapi_contracts = accept_openapi_contracts(client, contract_manifests)
        elif config.get("openapi_contracts"):
            openapi_contracts = accept_openapi_contracts(client, default_openapi_contract_paths())

        def call(method, path, **kwargs):
            response = client.request(method, "/api/v1" + path, **kwargs)
            if response.is_error:
                raise RuntimeError(f"Release acceptance HTTP {response.status_code}")
            body = response.json()
            return body.get("data", body)

        login = call(
            "POST", "/auth/login", json={"email": config["email"], "password": config["password"]}
        )
        client.headers["Authorization"] = "Bearer " + login["access_token"]
        client.headers["X-PuppyOne-Repository-Contract"] = "2"
        # Agent calls are prepaid. This account starts like any new user, with
        # its one-time trial; claiming again changes nothing.
        call("POST", "/ai/trial", json={})
        billing_reads = (
            accept_billing_reads(call, config["org_id"]) if config.get("billing_reads") else {}
        )
        cleared = clear_leftovers(call, config["org_id"])
        project = call(
            "POST",
            "/projects/",
            headers={"Idempotency-Key": str(uuid4())},
            json={"name": "Release acceptance " + uuid4().hex[:8], "org_id": config["org_id"]},
        )
        project_id = project["id"]
        run_id = None
        terminal = False
        received_reply = False
        try:
            # Clients enable the Project-root Git and CLI surfaces before using
            # Agent; a Cloud workspace clones through that Git surface.
            surfaces = call(
                "POST",
                f"/projects/{project_id}/access/surfaces/enable-target",
                json={"target": {"kind": "project_root", "project_id": project_id}},
            )
            if not {"git_remote", "cli"} <= {surface.get("kind") for surface in surfaces}:
                raise RuntimeError("Acceptance project access was not enabled")
            nonce = "release-" + uuid4().hex
            written = call(
                "POST",
                f"/content/{project_id}/write",
                json={"path": "release-check.md", "content": nonce, "node_type": "markdown"},
            )
            if not written.get("commit_id"):
                raise RuntimeError("Acceptance write produced no version")
            body = call("GET", f"/content/{project_id}/cat", params={"path": "release-check.md"})
            if body.get("content_text") != nonce:
                raise RuntimeError("Acceptance read differs from write")
            workspace, live_nonce = accept_workbench(call, project_id, nonce)
            upload = (
                accept_chunked_upload(call, project_id, workspace["generation"])
                if config.get("chunked_upload")
                else {}
            )
            started = time.monotonic()
            run = call(
                "POST",
                f"/projects/{project_id}/host/turns",
                timeout=HOST_TURN_SECONDS,
                json={
                    "request_id": str(uuid4()),
                    "prompt": "Read release-check.md and reply with its exact content. Do not modify any files.",
                },
            )
            run_id = run["id"]
            session_id = run.get("session_id")
            while time.monotonic() - started < 300:
                params = {"session_id": session_id} if session_id else None
                snapshot = call("GET", f"/projects/{project_id}/host/runs/{run_id}", params=params)
                for tool in snapshot.get("tools", []):
                    if tool["state"] == "waiting":
                        call(
                            "POST",
                            f"/projects/{project_id}/host/runs/{run_id}/approvals/{tool['call_id']}",
                            json={"decision_id": str(uuid4()), "allow": False},
                        )
                        raise RuntimeError("Read-only Agent acceptance requested a mutation")
                if snapshot["state"] == "succeeded":
                    terminal = True
                    received_reply = True
                    if live_nonce not in snapshot.get("snapshot", {}).get("text", ""):
                        raise RuntimeError("Agent did not read the live workspace edit")
                    current = call("GET", f"/projects/{project_id}/workbench").get("workspace")
                    if not current or any(
                        current.get(key) != workspace[key] for key in ("id", "generation")
                    ):
                        raise RuntimeError("Agent did not retain the opened workspace")
                    return {
                        **login_page,
                        **openapi_contracts,
                        **billing_reads,
                        **upload,
                        "leftover_projects_removed": cleared,
                        "authenticated_read_write": True,
                        "git_commit_created": True,
                        "agent_reply": True,
                        "live_files_read_write": True,
                        "live_edit_unpublished": True,
                        "agent_reads_live_edit": True,
                        "agent_seconds": round(time.monotonic() - started, 3),
                    }
                if snapshot["state"] in {"failed", "stopped", "conflict", "outcome_unknown"}:
                    terminal = True
                    raise RuntimeError("Agent acceptance did not succeed")
                time.sleep(2)
            raise TimeoutError("Agent acceptance timed out")
        finally:
            try:
                if run_id and not terminal:
                    call("POST", f"/projects/{project_id}/host/runs/{run_id}/stop")
            finally:
                remove_fixture(call, project_id, require_host=received_reply)
