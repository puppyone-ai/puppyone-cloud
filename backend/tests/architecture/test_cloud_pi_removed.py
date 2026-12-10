"""Architecture guard: Cloud Pi Run execution & HTTP routes are retired (Step 15e).

Built-in PuppyOne Agent runs now execute inside each cloud computer's PuppyOne
Host over SSH Channel 1 (Steps 15a-15d), and `agent_worker` manages cloud
computer machine lifecycle only (`SandboxModule`). Database tables are retained
without destructive migrations, but the retired Pi Run runtime, HTTP routes,
and Node Pi loop must not reappear.
"""

from __future__ import annotations

import re
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[2]
SCAN_ROOTS = (BACKEND_ROOT / "src", BACKEND_ROOT / "agent-worker")
SKIP_DIRS = {"__pycache__", "node_modules", ".venv", ".git", "target", "dist"}
TEXT_SUFFIXES = {".py", ".mjs", ".js", ".ts", ".json", ".sh", ".cmd", ".ps1"}

RETIRED_SYMBOLS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("RunSupervisor", re.compile(r"\bRunSupervisor\b")),
    ("PiLoop", re.compile(r"\bPiLoop\b")),
    ("PiWorker", re.compile(r"\bPiWorker\b")),
    ("SandboxExecution", re.compile(r"\bSandboxExecution\b")),
    ("agent.runtime.control", re.compile(r"\bagent\.runtime\.control\b")),
    ("agent.runtime.loop", re.compile(r"\bagent\.runtime\.loop\b")),
    ("agent.runtime.persistence", re.compile(r"\bagent\.runtime\.persistence\b")),
    ("platform.agent.router", re.compile(r"\bplatform\.agent\.router\b")),
    ("platform.agent.service", re.compile(r"\bplatform\.agent\.service\b")),
    ("platform.agent.dependencies", re.compile(r"\bplatform\.agent\.dependencies\b")),
    ("loop.mjs", re.compile(r"\bloop\.mjs\b")),
    ("worker.mjs", re.compile(r"\bworker\.mjs\b")),
    ("@earendil-works/pi-coding-agent", re.compile(r"@earendil-works/pi-coding-agent")),
)

RETIRED_PATHS = (
    "src/platform/agent/router.py",
    "src/platform/agent/service.py",
    "src/platform/agent/dependencies.py",
    "src/platform/agent/runtime/control",
    "src/platform/agent/runtime/execution",
    "src/platform/agent/runtime/loop",
    "src/platform/agent/runtime/persistence",
    "src/platform/workspace/execution/pi_worker.py",
    "agent-worker/loop.mjs",
    "agent-worker/worker.mjs",
    "agent-worker/tools.mjs",
    "agent-worker/tool-execution.mjs",
    "agent-worker/patch-dependencies.mjs",
)

RETIRED_OPENAPI_PREFIXES = (
    "/api/v1/agents/runs",
    "/api/v1/agents/requests",
    "/api/v1/agents/sessions",
)


def _iter_source_files():
    for root in SCAN_ROOTS:
        if not root.exists():
            continue
        for path in sorted(root.rglob("*")):
            if any(part in SKIP_DIRS for part in path.relative_to(BACKEND_ROOT).parts):
                continue
            if path.is_file() and (
                path.suffix in TEXT_SUFFIXES or path.name.startswith("Dockerfile")
            ):
                yield path


def test_no_retired_cloud_pi_symbols_in_backend_or_worker():
    hits: list[str] = []
    for path in _iter_source_files():
        rel = path.relative_to(BACKEND_ROOT).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")
        for label, pattern in RETIRED_SYMBOLS:
            for lineno, line in enumerate(text.splitlines(), 1):
                if pattern.search(line):
                    hits.append(f"{rel}:{lineno}: retired Cloud Pi symbol {label}")
                    break
    assert hits == [], "Retired Cloud Pi symbols must not exist:\n" + "\n".join(hits[:40])


def _path_has_live_files(path: Path) -> bool:
    if path.is_file():
        return True
    if not path.is_dir():
        return False
    return any(
        child.is_file() and "__pycache__" not in child.relative_to(path).parts
        for child in path.rglob("*")
    )


def test_retired_cloud_pi_files_are_deleted():
    present = [rel for rel in RETIRED_PATHS if _path_has_live_files(BACKEND_ROOT / rel)]
    assert present == [], f"Retired Cloud Pi files still exist: {present}"


def test_retired_cloud_pi_routes_absent_from_openapi():
    from src.main import app

    paths = sorted(app.openapi().get("paths", {}).keys())
    stray = [p for p in paths if any(p.startswith(prefix) for prefix in RETIRED_OPENAPI_PREFIXES)]
    assert stray == [], f"Retired Cloud Pi routes still mounted: {stray}"
