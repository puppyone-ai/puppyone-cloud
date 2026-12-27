"""Every required HTTP API route called by the companion Web checkout must exist in the same-commit backend OpenAPI.

Checks both the pinned Rust client operations and direct TypeScript/JavaScript calls under `frontend/`
(excluding tests and build output) and checks every `(method, path)` against
`src.main.app.openapi()`.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import pytest

from tests.architecture.openapi_support import (
    HTTP_METHODS,
    canonical_path,
    index_openapi_operations,
    match_operation,
)
from tests.support.web_client import FRONTEND_ROOT, client_requests

pytestmark = pytest.mark.contract

API_PREFIX = "/api/v1"

EXCLUDED_DIRS = frozenset({"node_modules", ".next", "tests", "__tests__", "public", "coverage", "dist"})
SOURCE_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs"})

# Shared cross-file endpoint builders exported from frontend modules.
SHARED_ENDPOINT_BUILDERS: dict[str, str] = {
    "workspaceEndpoint": "/api/v1/projects/{param}/workbench",
    "agentComputeEndpoint": "/api/v1/projects/{param}/agent-compute",
    "projectAccess": "/api/v1/projects/{param}/access",
}

# Methods inferred directly from helper function names.
HELPER_METHODS: dict[str, str] = {
    "get": "GET",
    "post": "POST",
    "put": "PUT",
    "patch": "PATCH",
    "del": "DELETE",
}

# Call wrappers whose HTTP method comes from an optional `{ method: '...' }` options argument (default GET).
REQUEST_FUNCTIONS = (
    "apiRequest",
    "apiRawRequest",
    "apiStreamRequest",
    "treeRequest",
    "fetch",
    "fetcher",
    "call",
)


@dataclass(frozen=True)
class FrontendApiCall:
    method: str
    path: str
    file: str
    line: int


def strip_js_comments(source: str) -> str:
    """Replace // and /* */ comments with spaces/newlines while preserving strings and line numbers."""
    out: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch in ("'", '"'):
            quote = ch
            j = i + 1
            while j < n:
                if source[j] == "\\":
                    j += 2
                    continue
                if source[j] == quote:
                    j += 1
                    break
                j += 1
            out.append(source[i:j])
            i = j
            continue
        if ch == "`":
            j = i + 1
            depth = 0
            while j < n:
                if source[j] == "\\":
                    j += 2
                    continue
                if source[j : j + 2] == "${":
                    depth += 1
                    j += 2
                    continue
                if source[j] == "}" and depth > 0:
                    depth -= 1
                    j += 1
                    continue
                if source[j] == "`" and depth == 0:
                    j += 1
                    break
                j += 1
            out.append(source[i:j])
            i = j
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            j = source.find("\n", i)
            if j == -1:
                break
            out.append(" " * (j - i))
            i = j
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            j = source.find("*/", i + 2)
            if j == -1:
                out.append("\n" * source[i:].count("\n"))
                break
            chunk = source[i : j + 2]
            out.append("".join("\n" if c == "\n" else " " for c in chunk))
            i = j + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _find_matching(text: str, open_idx: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    i = open_idx
    n = len(text)
    quote: str | None = None
    while i < n:
        c = text[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = None
        else:
            if c in ("'", '"', "`"):
                quote = c
            elif c == open_ch:
                depth += 1
            elif c == close_ch:
                depth -= 1
                if depth == 0:
                    return i
        i += 1
    return -1


def _split_top_level(arg_text: str) -> list[str]:
    args: list[str] = []
    start = 0
    dp = db = dk = 0
    quote: str | None = None
    i = 0
    n = len(arg_text)
    while i < n:
        c = arg_text[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = None
        else:
            if c in ("'", '"', "`"):
                quote = c
            elif c == "(":
                dp += 1
            elif c == ")":
                dp -= 1
            elif c == "{":
                db += 1
            elif c == "}":
                db -= 1
            elif c == "[":
                dk += 1
            elif c == "]":
                dk -= 1
            elif c == "," and dp == 0 and db == 0 and dk == 0:
                args.append(arg_text[start:i].strip())
                start = i + 1
        i += 1
    tail = arg_text[start:].strip()
    if tail:
        args.append(tail)
    return args


def _expand_template_interpolations(template_body: str, env: dict[str, str]) -> list[str]:
    """Resolve `${...}` placeholders inside a JS template literal."""
    results = [""]
    i = 0
    n = len(template_body)
    while i < n:
        idx = template_body.find("${", i)
        if idx == -1:
            tail = template_body[i:]
            results = [r + tail for r in results]
            break
        prefix = template_body[i:idx]
        results = [r + prefix for r in results]
        close = _find_matching(template_body, idx + 1, "{", "}")
        if close == -1:
            break
        inner = template_body[idx + 2 : close].strip()
        i = close + 1

        # Match helper call like `base(projectId)` or `workspaceEndpoint(projectId)` or identifier `BASE`
        call_m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)", inner)
        ident_m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)", inner)
        if call_m and call_m.group(1) in env:
            replacement = env[call_m.group(1)]
            results = [r + replacement for r in results]
        elif ident_m and ident_m.group(1) in env:
            replacement = env[ident_m.group(1)]
            results = [r + replacement for r in results]
        elif any(
            kw in inner.lower()
            for kw in ("query", "params", "qs", "searchparams", "?")
        ) and not inner.startswith("encodeURIComponent"):
            # Optional query string suffix like `${query}` or `${params}` appended right after a path
            # Leave empty so `/api/v1/templates${query}` normalizes to `/api/v1/templates`.
            pass
        elif inner in ("wsBase", "apiBase", "API_BASE_URL") or "apiOrigin" in inner or "getServerApiBaseUrl" in inner:
            # Origin prefix (skipped when normalizing relative path; wsBase marks WebSocket).
            if inner == "wsBase":
                results = ["ws://" + r for r in results]
        else:
            results = [r + "{param}" for r in results]
    return results


def _normalize_frontend_path(raw: str) -> str | None:
    """Normalize an extracted frontend URL/path to `/api/v1/...`, or None if non-backend/WebSocket."""
    s = raw.strip()
    if not s or s.startswith(("ws://", "wss://")):
        return None
    # Next.js proxy routes for upload/ingest:
    #   /api/upload?path=init -> /api/v1/upload/init
    #   /api/ingest?path=tasks/${taskId}&source_type=file -> /api/v1/ingest/tasks/{param}
    proxy_m = re.match(r"^/api/(upload|ingest)\?path=([^&#]+)", s)
    if proxy_m:
        service, subpath = proxy_m.group(1), proxy_m.group(2)
        subpath = subpath.split("&", 1)[0].strip("/")
        if not subpath:
            return None
        return f"/api/v1/{service}/{subpath}"

    # Strip query string and fragment
    s = s.split("?", 1)[0].split("#", 1)[0]
    # Unwrap `/api/backend` proxy prefix
    if s.startswith("/api/backend/"):
        s = s[len("/api/backend") :]
    if not s.startswith(API_PREFIX + "/") and s != API_PREFIX:
        return None
    # Normalize any repeated slashes and `{...}` placeholders
    s = re.sub(r"\{[^}]*\}", "{param}", s)
    s = re.sub(r"/{2,}", "/", s)
    # Ignore unresolved wildcard endings like `/api/v1/oauth/{param}` from generic helper wrapper
    if s in ("/api/v1", "/api/v1/", "/api/v1/oauth/{param}", "/api/v1/upload/{param}", "/api/v1/ingest/{param}"):
        return None
    return s


def _collect_local_path_env(clean: str) -> dict[str, str]:
    """Collect file-local base URL constants and helper functions."""
    env = dict(SHARED_ENDPOINT_BUILDERS)
    # Iteratively resolve up to 3 passes so chained helpers (base -> bindingPath -> ...) resolve cleanly.
    for _ in range(3):
        changed = False
        # const NAME = '/api/v1/...' or `...`
        for m in re.finditer(
            r"\b(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['\"`])((?:\\.|(?!\2).)*)\2",
            clean,
        ):
            name, quote, body = m.group(1), m.group(2), m.group(3)
            val = _expand_template_interpolations(body, env)[0] if quote == "`" else body
            norm = _normalize_frontend_path(val)
            if norm and env.get(name) != norm:
                env[name] = norm
                changed = True
        # const NAME = workspaceEndpoint(...) / agentComputeEndpoint(...)
        for m in re.finditer(
            r"\b(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)",
            clean,
        ):
            lhs, rhs = m.group(1), m.group(2)
            if rhs in env and env.get(lhs) != env[rhs]:
                env[lhs] = env[rhs]
                changed = True
        # const NAME = (...) => `...`  OR  function NAME(...) { ... return `...`; }
        for m in re.finditer(
            r"\b(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*(?:\{[^}]*\breturn\s+)?(['\"`])((?:\\.|(?!\2).)*)\2",
            clean,
        ):
            name, quote, body = m.group(1), m.group(2), m.group(3)
            val = _expand_template_interpolations(body, env)[0] if quote == "`" else body
            norm = _normalize_frontend_path(val)
            if norm and env.get(name) != norm:
                env[name] = norm
                changed = True
        for m in re.finditer(
            r"\bfunction\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)[^{]*\{[^{}]*\breturn\s+(['\"`])((?:\\.|(?!\2).)*)\2",
            clean,
        ):
            name, quote, body = m.group(1), m.group(2), m.group(3)
            val = _expand_template_interpolations(body, env)[0] if quote == "`" else body
            norm = _normalize_frontend_path(val)
            if norm and env.get(name) != norm:
                env[name] = norm
                changed = True
        if not changed:
            break
    return env


def _resolve_url_expr(expr: str, env: dict[str, str]) -> list[str]:
    """Resolve a JS/TS expression representing an endpoint URL to normalized `/api/v1/...` path(s)."""
    expr = expr.strip()
    # Unwrap backendResourceUrl(...)
    wrap_m = re.fullmatch(r"backendResourceUrl\s*\((.*)\)", expr, re.DOTALL)
    if wrap_m:
        expr = wrap_m.group(1).strip()

    # Handle `+ query(...)` concatenation like `projectBase(projectId) + query(...)`
    if "+" in expr and not expr.startswith(("'", '"', "`")):
        left = expr.split("+", 1)[0].strip()
        right = expr.split("+", 1)[1].strip()
        # Only concatenate literal suffixes, drop dynamic query() calls
        left_paths = _resolve_url_expr(left, env)
        if left_paths:
            lit_m = re.fullmatch(r"(['\"])(/[^'\"]*)\1", right)
            if lit_m:
                return [p + lit_m.group(2) for p in left_paths]
            return left_paths

    # Single/double quoted literal
    m = re.fullmatch(r"(['\"])((?:\\.|(?!\1).)*)\1", expr)
    if m:
        norm = _normalize_frontend_path(m.group(2))
        return [norm] if norm else []

    # Template literal
    if expr.startswith("`") and expr.endswith("`"):
        body = expr[1:-1]
        out: list[str] = []
        for candidate in _expand_template_interpolations(body, env):
            norm = _normalize_frontend_path(candidate)
            if norm:
                out.append(norm)
        return out

    # Helper call: `workspaceEndpoint(projectId)` or `bindingPath(id)`
    call_m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)", expr)
    if call_m and call_m.group(1) in env:
        return [env[call_m.group(1)]]

    # Direct identifier: `endpoint`, `globalBase`, `BASE`
    ident_m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)", expr)
    if ident_m and ident_m.group(1) in env:
        return [env[ident_m.group(1)]]

    return []


def _method_from_options(options_expr: str) -> str:
    m = re.search(r"\bmethod\s*:\s*['\"](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['\"]", options_expr, re.IGNORECASE)
    if m:
        return m.group(1).upper()
    return "GET"


FRONTEND_FILE_HINTS = (
    "/api/v1",
    "/api/upload",
    "/api/ingest",
    "workspaceEndpoint",
    "agentComputeEndpoint",
    "projectAccess",
    "oauthBackendUrl",
)


def extract_from_frontend_file(file_path: Path, rel_path: str) -> list[FrontendApiCall]:
    raw = file_path.read_text(encoding="utf-8", errors="ignore")
    if not any(hint in raw for hint in FRONTEND_FILE_HINTS):
        return []
    clean = strip_js_comments(raw)
    if not clean.strip():
        return []

    env = _collect_local_path_env(clean)
    calls: list[FrontendApiCall] = []

    def add(method: str, path: str, offset: int) -> None:
        if method not in HTTP_METHODS:
            return
        line = clean.count("\n", 0, offset) + 1
        calls.append(FrontendApiCall(method=method, path=path, file=rel_path, line=line))

    # Special case 1: OAuth provider factory (`oauthApi.ts` / `OAUTH_PROVIDERS`)
    if "oauthBackendUrl" in clean and "oauthFetch" in clean:
        slugs = re.findall(r"\bslug\s*:\s*['\"]([a-z0-9-]+)['\"]", clean)
        for slug in sorted(set(slugs)):
            for method, action in (
                ("GET", "authorize"),
                ("POST", "callback"),
                ("GET", "status"),
                ("DELETE", "disconnect"),
            ):
                add(method, f"/api/v1/oauth/{slug}/{action}", 0)

    # Special case 2: `access/lifecycle/api.ts` loadAccess looping over literal collection names
    for m in re.finditer(
        r"\[\s*([^\]]+)\s*\]\.map\s*\(\s*(\w+)\s*=>\s*accessRequest(?:<[^>]*>)?\s*\(\s*['\"](GET|POST|PUT|PATCH|DELETE)['\"]\s*,\s*`([^`]+)`",
        clean,
    ):
        items = re.findall(r"['\"]([a-z0-9_-]+)['\"]", m.group(1))
        var_name = m.group(2)
        method = m.group(3).upper()
        tmpl = m.group(4)
        for item in items:
            replaced = tmpl.replace("${" + var_name + "}", item)
            for candidate in _expand_template_interpolations(replaced, env):
                norm = _normalize_frontend_path(candidate)
                if norm:
                    add(method, norm, m.start())

    # Pattern A: method-specific helpers `get(...)`, `post(...)`, `put(...)`, `patch(...)`, `del(...)`,
    #            `t.get(...)`, `t.post(...)`, `t.put(...)`, `t.patch(...)`, `t.del(...)`
    helper_pat = re.compile(
        r"(?:(?<=\.)|(?<![A-Za-z0-9_$.]))(get|post|put|patch|del)\s*(?:<[^>()]*>)?\s*\("
    )
    for m in helper_pat.finditer(clean):
        fn_name = m.group(1)
        # Skip property definitions like `get foo()` or `get:`
        open_p = m.end() - 1
        close_p = _find_matching(clean, open_p, "(", ")")
        if close_p == -1:
            continue
        args = _split_top_level(clean[open_p + 1 : close_p])
        if not args:
            continue
        for path in _resolve_url_expr(args[0], env):
            add(HELPER_METHODS[fn_name], path, m.start())

    # Pattern B: `accessRequest('METHOD', url, ...)`
    for m in re.finditer(r"\baccessRequest\s*(?:<[^>()]*>)?\s*\(", clean):
        open_p = m.end() - 1
        close_p = _find_matching(clean, open_p, "(", ")")
        if close_p == -1:
            continue
        args = _split_top_level(clean[open_p + 1 : close_p])
        if len(args) >= 2:
            mm = re.fullmatch(r"['\"](GET|POST|PUT|PATCH|DELETE)['\"]", args[0].strip(), re.IGNORECASE)
            if mm:
                for path in _resolve_url_expr(args[1], env):
                    add(mm.group(1).upper(), path, m.start())

    # Pattern C: generic request callers (`apiRequest`, `apiRawRequest`, `apiStreamRequest`,
    #            `treeRequest`, `fetch`, `fetcher`, `call`)
    req_pat = re.compile(
        r"(?<![A-Za-z0-9_$.])(" + "|".join(REQUEST_FUNCTIONS) + r")\s*(?:<[^>()]*>)?\s*\("
    )
    for m in req_pat.finditer(clean):
        open_p = m.end() - 1
        close_p = _find_matching(clean, open_p, "(", ")")
        if close_p == -1:
            continue
        args = _split_top_level(clean[open_p + 1 : close_p])
        if not args:
            continue
        method = _method_from_options(args[1]) if len(args) >= 2 else "GET"
        for path in _resolve_url_expr(args[0], env):
            add(method, path, m.start())

    # Pattern D: `useSWR(cond ? '/api/v1/...' : null, get)`
    for m in re.finditer(r"\buseSWR\s*(?:<[^>()]*>)?\s*\(", clean):
        open_p = m.end() - 1
        close_p = _find_matching(clean, open_p, "(", ")")
        if close_p == -1:
            continue
        args = _split_top_level(clean[open_p + 1 : close_p])
        if not args:
            continue
        # Extract any `/api/v1/...` string/template inside the first arg (e.g. ternary)
        for lit in re.finditer(r"(['\"`])([^'\"`]*?/api/v1/[^'\"`]*)\1", args[0]):
            expr = lit.group(0)
            for path in _resolve_url_expr(expr, env):
                add("GET", path, m.start())

    # Pattern E: workspaceSession.ts local `request(suffix, init)` wrapping `apiRawRequest(endpoint + suffix, init)`
    if "apiRawRequest<T>(endpoint + suffix" in clean and "endpoint" in env:
        base_ep = env["endpoint"]
        for m in re.finditer(r"(?<![A-Za-z0-9_$.])request\s*(?:<[^>()]*>)?\s*\(", clean):
            open_p = m.end() - 1
            close_p = _find_matching(clean, open_p, "(", ")")
            if close_p == -1:
                continue
            args = _split_top_level(clean[open_p + 1 : close_p])
            if not args:
                continue
            sfx_m = re.fullmatch(r"(['\"])([^'\"]*)\1", args[0].strip())
            if sfx_m:
                method = _method_from_options(args[1]) if len(args) >= 2 else "GET"
                norm = _normalize_frontend_path(base_ep + sfx_m.group(2))
                if norm:
                    add(method, norm, m.start())

    return calls


def iter_frontend_files(frontend_root: Path = FRONTEND_ROOT) -> list[Path]:
    files: list[Path] = []
    if not frontend_root.exists():
        return files
    for path in sorted(frontend_root.rglob("*")):
        if not path.is_file() or path.suffix not in SOURCE_EXTS:
            continue
        rel_parts = path.relative_to(frontend_root).parts
        if any(part in EXCLUDED_DIRS for part in rel_parts):
            continue
        name = path.name
        if ".test." in name or ".spec." in name or (rel_parts[0] == "scripts" and name.startswith("test-")):
            continue
        files.append(path)
    return files


def _client_calls(frontend_root: Path, files: list[Path]) -> list[FrontendApiCall]:
    """Check the commands issued by the shipped Web client, including BFF transfers.

    Keep actual application call sites. Retirements apply to exactly the reviewed
    callers, never to an operation name, directory or whole URL prefix.
    """
    catalog = client_requests(frontend_root)
    if catalog is None:
        return []
    operations = catalog["cloud"] | catalog["server"]
    sites: dict[str, list[tuple[str, int]]] = {}
    providers = set()
    for file in files:
        rel = file.relative_to(frontend_root).as_posix()
        if not rel.startswith(("client/", "packages/cloud-core/src/")):
            continue
        text = strip_js_comments(file.read_text(encoding="utf-8"))
        if rel == "client/application/imports/oauth.ts":
            providers.update(re.findall(r"\bslug\s*:\s*['\"]([a-z0-9-]+)['\"]", text))
        for match in re.finditer(r"""['"]([\w.]+)['"]""", text):
            name = match[1]
            if name in operations:
                sites.setdefault(name, []).append(("frontend/" + rel, text.count("\n", 0, match.start()) + 1))

    calls = []
    for name, (method, address, *options) in operations.items():
        transport = options[0] if options else "api"
        if method in {"WS", "SDK"} or transport == "local":
            continue
        assert method in HTTP_METHODS, f"Unknown request method for {name}"
        assert name in sites, f"Client operation has no caller: {name}"
        if address.startswith("/api/v1/oauth/{provider}/"):
            assert providers, "Missing Web OAuth provider registry"
            addresses = [address.replace("{provider}", slug) for slug in sorted(providers)]
        else:
            addresses = [address]
        for endpoint in addresses:
            path = _normalize_frontend_path(re.sub(r"\{[^}]+\}", "{param}", endpoint))
            assert path, f"Unknown Web backend destination for {name}: {endpoint}"
            calls.extend(FrontendApiCall(file=rel, line=line, method=method, path=path) for rel, line in sites[name])
    return calls


def extract_frontend_api_usage(frontend_root: Path = FRONTEND_ROOT) -> dict[tuple[str, str], list[str]]:
    grouped: dict[tuple[str, str], list[str]] = {}
    files = iter_frontend_files(frontend_root)
    for call in _client_calls(frontend_root, files):
        grouped.setdefault((call.method, call.path), []).append(f"{call.file}:{call.line}")
    for file_path in files:
        # Stable identifiers in the reviewed historical call-site inventory.
        rel = "frontend/" + file_path.relative_to(frontend_root).as_posix()
        for call in extract_from_frontend_file(file_path, rel):
            grouped.setdefault((call.method, call.path), []).append(f"{call.file}:{call.line}")
    return {k: sorted(set(v)) for k, v in sorted(grouped.items(), key=lambda x: (x[0][1], x[0][0]))}


def find_missing_frontend_endpoints(
    usage: dict[tuple[str, str], list[str]],
    openapi: dict,
) -> list[tuple[str, str, list[str]]]:
    ops = index_openapi_operations(openapi)
    missing: list[tuple[str, str, list[str]]] = []
    for (method, path), sources in usage.items():
        if match_operation(ops, method, path, allow_trailing_slash_fallback=True) is None:
            missing.append((method, path, sources))
    return missing


def test_pinned_websocket_operations_match_mounted_routes():
    from fastapi.routing import APIWebSocketRoute
    from src.main import app

    catalog = client_requests(FRONTEND_ROOT)
    if catalog is None:
        # Older Web releases used direct TS URLs and had no operation manifest.
        assert (FRONTEND_ROOT / "lib/gitHealthApi.ts").is_file()
        return

    # Web's middleware promotes browser subprotocol proofs to native headers.
    # The user's browser never gets to choose the Cloud destination.
    relays = {
        "/api/host-socket/screen/{registration}": "/api/v1/hosts/devices/{registration}/screen",
        "/api/host-socket/tunnel/{folder}": "/api/v1/hosts/folders/{folder}/tunnel",
    }
    registered = {canonical_path(route.path) for route in app.routes if isinstance(route, APIWebSocketRoute)}
    seen = set()
    for name, (method, path, *options) in (catalog["cloud"] | catalog["server"]).items():
        if method != "WS":
            continue
        if options == ["relay"]:
            assert name in catalog["server"]
            path = relays[path]
        else:
            assert options == ["socket"]
        assert canonical_path(path) in registered, f"Missing WebSocket endpoint for {name}: {path}"
        seen.add(name)
    assert {"screens.personal", "folders.tunnel", "screens.signal", "screens.rfb", "history.changes"} <= seen


def test_web_request_contract_tracks_actual_callers_and_rejects_drift(tmp_path: Path):
    import hashlib

    package = tmp_path / "packages/client-wasm"
    package.mkdir(parents=True)
    clients = tmp_path / "client/application"
    clients.mkdir(parents=True)
    (clients / "list.ts").write_text(
        "const load = () => request(['computers.list']);\n// request(['computers.list'])\n", encoding="utf-8",
    )
    (clients / "other.ts").write_text(
        "request(['computers.list']);\nrequest(['file.read', id]);\n", encoding="utf-8",
    )
    schema = {"schemaVersion": 1, "cloud": {"computers.list": ["GET", "/api/v1/hosts"]},
              "server": {"file.read": ["GET", "/api/v1/projects/{project}/workbench/file"]}}
    contract = package / "requests.json"
    contract.write_bytes(json.dumps(schema).encode())
    (package / "operations.ts").write_bytes(b"fixture")
    (package / "client_core_bg.wasm").write_bytes(b"fixture")
    (package / "manifest.json").write_text(json.dumps({
        f"packages/client-wasm/{p.name}": hashlib.sha256(p.read_bytes()).hexdigest()
        for p in package.iterdir() if p.is_file()
    }), encoding="utf-8")
    usage = extract_frontend_api_usage(tmp_path)
    assert usage["GET", "/api/v1/hosts"] == [
        "frontend/client/application/list.ts:1",
        "frontend/client/application/other.ts:1",
    ]
    assert usage["GET", "/api/v1/projects/{param}/workbench/file"] == ["frontend/client/application/other.ts:2"]
    contract.write_bytes(b"{}")
    with pytest.raises(AssertionError, match="Stale Web artifact"):
        extract_frontend_api_usage(tmp_path)


def test_frontend_extractor_extracts_routes_and_ignores_tests_and_comments(tmp_path: Path):
    fe = tmp_path / "frontend"
    (fe / "lib").mkdir(parents=True)
    (fe / "lib" / "sampleApi.ts").write_text(
        """
// fetch('/api/v1/commented/route', { method: 'POST' })
const base = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/items`;
export async function run(id: string) {
  await get('/api/v1/projects/');
  await post(`${base(id)}/create`, {});
  await apiRawRequest(`${base(id)}/${id}`, { method: 'DELETE' });
  await fetch('/api/upload?path=init', { method: 'POST' });
}
""",
        encoding="utf-8",
    )
    (fe / "tests").mkdir()
    (fe / "tests" / "ignored.test.ts").write_text(
        "get('/api/v1/test-only/never');",
        encoding="utf-8",
    )
    usage = extract_frontend_api_usage(fe)
    assert set(usage) == {
        ("GET", "/api/v1/projects/"),
        ("POST", "/api/v1/projects/{param}/items/create"),
        ("DELETE", "/api/v1/projects/{param}/items/{param}"),
        ("POST", "/api/v1/upload/init"),
    }


def test_frontend_missing_endpoint_checker_detects_removed_routes():
    usage = {
        ("GET", "/api/v1/projects/"): ["frontend/lib/projectsApi.ts:83"],
        ("POST", "/api/v1/does/not/exist"): ["frontend/lib/broken.ts:12"],
    }
    openapi = {"paths": {"/api/v1/projects/": {"get": {}}}}
    missing = find_missing_frontend_endpoints(usage, openapi)
    assert missing == [("POST", "/api/v1/does/not/exist", ["frontend/lib/broken.ts:12"])]


def _retired_calls() -> Counter[tuple[str, str]]:
    # Only the exact existing call sites for reviewed removals are tracked
    # separately. New files, methods and additional callers must still fail.
    root = Path(__file__).parent
    retired_paths = set()
    for name in ("native_engine", "synchronize", "sandbox_endpoint"):
        delta = json.loads((root / f"{name}_retirement_contract_delta.json").read_text())
        retired_paths.update(canonical_path(path) for path in delta["paths"]["removed"])
    inventory = json.loads((root / "retired_frontend_calls.json").read_text())
    # The same two callers moved into Application. Keep the exact reviewed
    # method/path multiplicities for both Web revisions during the rollout.
    moved = {
        "frontend/contexts/AgentContext.tsx": "frontend/client/application/agentConfigurations.ts",
        "frontend/lib/conflictApi.ts": "frontend/client/application/repository/conflicts.ts",
    } if client_requests(FRONTEND_ROOT) is not None else {}
    calls = Counter()
    for source, operations in inventory.items():
        source = moved.get(source, source)
        for operation in operations:
            _, path = operation.split(" ", 1)
            assert canonical_path(path) in retired_paths, f"Not a reviewed retirement: {operation}"
            calls[source, operation] += 1
    return calls


def _unaccounted_calls(missing, retired):
    remaining = retired.copy()
    unexpected = []
    for method, path, sources in missing:
        for source in sources:
            file = source.rsplit(":", 1)[0]
            key = (file, f"{method} {path}")
            if remaining[key]:
                remaining[key] -= 1
            else:
                unexpected.append((method, path, source))
    return unexpected, +remaining


def test_retired_calls_do_not_exempt_another_file_method_or_extra_caller():
    known = Counter({("old.ts", "GET /old"): 1})
    missing = [("GET", "/old", ["old.ts:1", "old.ts:2", "new.ts:1"]), ("POST", "/old", ["old.ts:3"])]
    unexpected, stale = _unaccounted_calls(missing, known)
    assert [row[2] for row in unexpected] == ["old.ts:2", "new.ts:1", "old.ts:3"]
    assert not stale
    assert _unaccounted_calls([], known) == ([], known)


def test_every_required_frontend_endpoint_exists_in_backend_openapi():
    from src.main import app

    usage = extract_frontend_api_usage(FRONTEND_ROOT)
    # machinePool disables this optional heartbeat on 404/405. A different
    # caller must establish its own fallback or require a server route.
    presence = ("POST", "/api/v1/projects/{param}/workbench/presence")
    pool = "features/ade/store/machinePool.ts"
    caller = "client/application/cloudComputers/workbench.ts" if client_requests(FRONTEND_ROOT) else pool
    if [ref.rsplit(":", 1)[0] for ref in usage.get(presence, [])] == [f"frontend/{caller}"]:
        heartbeat = (FRONTEND_ROOT / pool).read_text(encoding="utf-8")
        assert "status === 404 || status === 405" in heartbeat
        assert "presenceUnsupported = true" in heartbeat
        del usage[presence]
    missing = find_missing_frontend_endpoints(usage, app.openapi())
    assert len(usage) - len(missing) >= 50, "Expected broad coverage of current frontend API calls"
    unexpected, stale = _unaccounted_calls(missing, _retired_calls())
    assert not unexpected, f"Frontend calls missing from OpenAPI: {unexpected}"
    assert not stale, f"Remove obsolete entries from retired_frontend_calls.json: {stale}"
