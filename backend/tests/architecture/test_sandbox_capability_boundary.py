"""Architecture guard: business modules query capabilities, never provider names.

Enforces platforms-and-providers.md §8: business code under ``backend/src/platform/``
(outside ``sandbox/``) must not branch on compute provider names, provider-specific
mode/transport literals, or ad-hoc ``getattr`` probes against provider hooks.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "src"
PLATFORM_DIR = SRC / "platform"
SANDBOX_DIR = PLATFORM_DIR / "sandbox"

PROVIDER_PATTERN = re.compile(
    r"is_sprites_v1_binding"
    r"|uses_sprites_v1_single_host"
    r"|_is_fly_host_export"
    r"|is_sprites_v1_deployment"
    r"|sprites_api_mode"
    r'|provider"\)\s*==\s*"(?:fly|sprites|docker|e2b)"'
    r'|provider"\)\s*!=\s*"(?:fly|sprites)"'
    r'|==\s*"(?:fly|sprites|docker|e2b)"'
    r'|!=\s*"(?:fly|sprites|docker|e2b)"'
    r'|"fly_host_export"'
    r'|"sprites_internal"'
    r"|fly_6pn"
)

FORBIDDEN_PROVIDER_GETATTR_HOOKS = frozenset(
    {
        "run_layers",
        "install_network",
        "is_desktop_installed",
        "ensure_desktop_installed",
        "ensure_npm_installed",
        "host_export_endpoint",
        "ensure_host_export_grant",
        "revoke_host_export_grant",
        "replace_compute",
    }
)


def _business_python_files() -> list[Path]:
    return sorted(
        path
        for path in PLATFORM_DIR.rglob("*.py")
        if SANDBOX_DIR not in path.parents and path.parent != SANDBOX_DIR
    )


def test_business_modules_contain_no_provider_name_branches():
    violations: list[tuple[str, int, str]] = []
    for path in _business_python_files():
        rel = str(path.relative_to(SRC))
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            match = PROVIDER_PATTERN.search(line)
            if match:
                violations.append((rel, lineno, match.group(0)))
    assert not violations, (
        "Provider-name or provider-specific mode branches found outside sandbox/: "
        + ", ".join(f"{rel}:{lineno} ({tok})" for rel, lineno, tok in violations)
    )


def test_business_modules_do_not_probe_provider_hooks_with_getattr():
    violations: list[tuple[str, int, str]] = []
    for path in _business_python_files():
        rel = str(path.relative_to(SRC))
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "getattr"
                and len(node.args) >= 2
                and isinstance(node.args[1], ast.Constant)
                and isinstance(node.args[1].value, str)
                and node.args[1].value in FORBIDDEN_PROVIDER_GETATTR_HOOKS
            ):
                violations.append((rel, node.lineno, node.args[1].value))
    assert not violations, (
        "Business modules must use typed capabilities/protocols instead of getattr(): "
        + ", ".join(f"{rel}:{lineno} ({attr})" for rel, lineno, attr in violations)
    )
