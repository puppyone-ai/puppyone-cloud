"""Name guard: the retired Cloud BYO CLI compatibility layer must never return.

Cloud computers install, authenticate, and run BYO CLIs through their PuppyOne
Host (ADR-025). The old control-plane exec bridge (`exec_bridge.py`, `execd`,
`exec-relay.mjs`, `agent_exec` stream, `personal_agent_control`, and the
`agent-compute/*.mjs` scripts) was retired in Step 14g. Only
`agent-worker/agent-compute/catalog.json` remains as the pinned CLI manifest
for the Host's `--cli-manifest` flag.
"""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
SCAN_ROOTS = (BACKEND / "src", BACKEND / "agent-worker")
SKIP_DIRS = {"node_modules", "__pycache__", "target", ".git", ".venv", "dist"}
TEXT_SUFFIXES = {
    ".py",
    ".mjs",
    ".js",
    ".ts",
    ".json",
    ".sh",
    ".ps1",
    ".md",
    ".txt",
    ".toml",
    ".yml",
    ".yaml",
}

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("exec_bridge", re.compile(r"\bexec_bridge\b")),
    ("personal_agent_control", re.compile(r"\bpersonal_agent_control\b")),
    ("agent-discover", re.compile(r"\bagent-discover\b")),
    ("agent-inspect", re.compile(r"\bagent-inspect\b")),
    ("agent-install", re.compile(r"\bagent-install\b")),
    ("agent-auth-start", re.compile(r"\bagent-auth-start\b")),
    ("agent-auth-status", re.compile(r"\bagent-auth-status\b")),
    ("agent-auth-callback", re.compile(r"\bagent-auth-callback\b")),
    ("agent-auth-logout", re.compile(r"\bagent-auth-logout\b")),
    ("agent-run", re.compile(r"\bagent-run\b")),
    ("agent-stop", re.compile(r"\bagent-stop\b")),
    ("exec-relay", re.compile(r"\bexec-relay\b")),
    ("execd", re.compile(r"\bexecd\b")),
    ("agent_exec", re.compile(r"\bagent_exec\b")),
    ("thin_executor", re.compile(r"\bthin_executor\b")),
    ("PersonalAgentExecBridge", re.compile(r"\bPersonalAgentExecBridge\b")),
    ("PersonalAgentSessionStore", re.compile(r"\bPersonalAgentSessionStore\b")),
    ("personal_agent_host_unsupported", re.compile(r"\bpersonal_agent_host_unsupported\b")),
    (
        "personal_agent_thin_executor_unsupported",
        re.compile(r"\bpersonal_agent_thin_executor_unsupported\b"),
    ),
)

RETIRED_PYTHON_MODULES = (
    "src.platform.agent_compute.exec_bridge",
    "src.platform.agent_compute.sessions",
    "src.platform.agent_compute.schemas",
)

RETIRED_AGENT_WORKER_PATHS = (
    "agent-compute/acp-probe.mjs",
    "agent-compute/agent-env.mjs",
    "agent-compute/install.mjs",
    "agent-compute/login.mjs",
    "agent-compute/models.mjs",
    "agent-compute/runs.mjs",
    "agent-compute/status.mjs",
    "agent-compute/tests",
    "agent-host.test.mjs",
    "exec-relay.mjs",
    "execd",
    "execd.test.mjs",
    "PersonalAgentE2E.Dockerfile",
)


def _iter_source_files():
    for root in SCAN_ROOTS:
        for path in sorted(root.rglob("*")):
            if any(part in SKIP_DIRS for part in path.parts):
                continue
            if not path.is_file():
                continue
            if path.suffix in TEXT_SUFFIXES or path.name == "Dockerfile" or path.name.endswith(".Dockerfile"):
                yield path


def test_retired_byo_compat_names_do_not_appear_in_src_or_agent_worker():
    hits: list[str] = []
    for path in _iter_source_files():
        text = path.read_text(encoding="utf-8", errors="ignore")
        rel = path.relative_to(BACKEND).as_posix()
        for label, pattern in FORBIDDEN_PATTERNS:
            for lineno, line in enumerate(text.splitlines(), start=1):
                if pattern.search(line):
                    hits.append(f"{rel}:{lineno}: {label}")
                    break
    assert hits == [], "Retired Cloud BYO compatibility names found:\n" + "\n".join(hits)


def test_retired_byo_compat_modules_and_scripts_are_deleted():
    for mod in RETIRED_PYTHON_MODULES:
        assert importlib.util.find_spec(mod) is None, f"Retired module still importable: {mod}"
    worker_root = BACKEND / "agent-worker"
    for rel in RETIRED_AGENT_WORKER_PATHS:
        assert not (worker_root / rel).exists(), f"Retired agent-worker path still exists: {rel}"
    assert (worker_root / "agent-compute" / "catalog.json").is_file()


def test_retired_agent_compute_byo_routes_are_not_registered():
    from src.main import app

    registered = {route.path for route in app.routes if hasattr(route, "path")}
    retired_prefixes = (
        "/api/v1/projects/{project_id}/agent-compute/agents",
        "/api/v1/projects/{project_id}/agent-compute/exec",
        "/api/v1/projects/{project_id}/agent-compute/runs",
        "/api/v1/projects/{project_id}/agent-compute/sessions",
        "/api/v1/projects/{project_id}/workbench/personal-agent/agents",
        "/api/v1/projects/{project_id}/workbench/personal-agent/exec",
        "/api/v1/projects/{project_id}/workbench/personal-agent/runs",
    )
    still_mounted = sorted(
        path for path in registered if path.startswith(retired_prefixes)
    )
    assert still_mounted == [], f"Retired BYO routes still mounted: {still_mounted}"

    required_kept = {
        "/api/v1/projects/{project_id}/agent-compute",
        "/api/v1/projects/{project_id}/agent-compute/open",
        "/api/v1/projects/{project_id}/agent-compute/catalog",
        "/api/v1/projects/{project_id}/workbench/personal-agent",
        "/api/v1/projects/{project_id}/workbench/personal-agent/open",
    }
    assert required_kept <= registered
