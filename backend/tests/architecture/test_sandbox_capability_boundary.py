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
    r'|provider"\)\s*==\s*"(?:fly|sprites(?:_v[12])?|docker|e2b)"'
    r'|provider"\)\s*!=\s*"(?:fly|sprites(?:_v[12])?)"'
    r'|==\s*"(?:fly|sprites(?:_v[12])?|docker|e2b)"'
    r'|!=\s*"(?:fly|sprites(?:_v[12])?|docker|e2b)"'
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


GUEST_RUNTIME_PATH = re.compile(r"/opt/puppyone-agent|C:\\\\ProgramData\\\\PuppyOne")
GUEST_PATH_OWNERS = (SANDBOX_DIR / "platforms", SANDBOX_DIR / "providers")


def test_in_machine_runtime_paths_live_only_in_platforms_and_providers():
    """Where the runtime sits inside a computer is owned by ``sandbox/platforms/``.

    Providers may still name it for their own boot steps; everything else asks
    ``guest_platform_for(binding).agent_command(...)`` so a Windows or macOS
    computer gets its own layout without touching business code.
    """
    violations: list[tuple[str, int]] = []
    for path in sorted(SRC.rglob("*.py")):
        if any(owner == path.parent or owner in path.parents for owner in GUEST_PATH_OWNERS):
            continue
        rel = str(path.relative_to(SRC))
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            if GUEST_RUNTIME_PATH.search(line):
                violations.append((rel, lineno))
    assert not violations, (
        "In-machine runtime paths outside sandbox/platforms or sandbox/providers: "
        + ", ".join(f"{rel}:{lineno}" for rel, lineno in violations)
    )


def test_sprites_adapters_and_shared_transport_are_independent():
    adapters = {"sprites_v1", "sprites_v2"}
    for folder in ("providers/sprites_v1", "providers/sprites_v2", "integrations/sprites"):
        root = SANDBOX_DIR / folder
        assert (root / "__init__.py").exists()
        for path in root.rglob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, (ast.Import, ast.ImportFrom)):
                    modules = [alias.name for alias in node.names]
                    if isinstance(node, ast.ImportFrom) and node.module:
                        modules.append(node.module)
                    for module in modules:
                        assert not (set(module.split(".")) & (adapters - {root.name})), (
                            path,
                            node.lineno,
                            module,
                        )
                if isinstance(node, ast.Attribute):
                    assert node.attr not in {
                        "CLOUD_AGENT_SPRITES_API_MODE",
                        "CLOUD_AGENT_SPRITES_TOKEN",
                    }, (path, node.lineno, node.attr)
