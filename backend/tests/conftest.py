"""Global test configuration — set required env vars for unit test collection.

Integration tests that need live services (Supabase, S3, MineRU) should
use pytest marks and skip appropriately.
"""

import os
from pathlib import Path

import pytest

# Local launch defaults must not become ambient variables when a test imports
# src.main. Tests of file-based settings opt in with Settings(_env_file=...).
os.environ["PYTHON_DOTENV_DISABLED"] = "1"

# Set minimal env vars so test modules can import without crashing.
# These are dummy values — tests that need real services should mock them.
os.environ.setdefault("SUPABASE_URL", "http://localhost:54321")
os.environ.setdefault("SUPABASE_KEY", "test-key-for-unit-tests")
os.environ.setdefault("INTERNAL_API_SECRET", "test-secret-for-unit-tests")
os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("SKIP_AUTH", "true")
# Existing tests assume open repository writes; new policy tests explicitly
# switch to REPOSITORY_POLICY=vm-only.
os.environ.setdefault("REPOSITORY_POLICY", "open")
# Tests opt into managed inference explicitly; a developer's .env must not
# combine a paid gateway with the collection-time test authentication bypass.
os.environ.setdefault("MANAGED_AI_ENABLED", "false")
# Runtime tests explicitly choose hosted providers when needed. Ordinary tests
# use the local provider and cannot accidentally allocate the new paid default.
os.environ.setdefault("CLOUD_AGENT_SANDBOX_PROVIDER", "docker")
os.environ.setdefault("CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "")
# Unit tests must never write transport caches into the developer's home.
# PID isolation also prevents concurrent pytest workers from sharing locks or
# stale refs while still allowing cache behavior to be exercised.
_configured_git_cache = "PUPPYONE_GIT_VIEW_CACHE_DIR" in os.environ
os.environ.setdefault(
    "PUPPYONE_GIT_VIEW_CACHE_DIR",
    f"/tmp/puppyone-git-view-cache-{os.getpid()}",
)

# Materialize Settings while the safe test-only cache root is present.  The
# transport adapter intentionally gives a live environment override priority
# over Settings in production, so leaving our synthetic override in os.environ
# would make tests unable to exercise/override the Settings branch.  Preserve a
# caller-supplied environment value, but remove only the value created above.
from src.config import settings as _settings  # noqa: E402,F401

if not _configured_git_cache:
    _settings.GIT_VIEW_CACHE_DIR = Path(f"/tmp/puppyone-git-view-cache-{os.getpid()}")
    os.environ.pop("PUPPYONE_GIT_VIEW_CACHE_DIR", None)


@pytest.fixture(scope="session", autouse=True)
def _project_write_admission():
    """Production processes install this at startup; see test_write_admission_wiring."""
    from src.composition.agent import install_agent
    from src.composition.project import install_project_entry_points
    from src.platform.project.write_lease import install_storage_write_admission

    install_storage_write_admission()
    install_agent()
    install_project_entry_points()


# Test kind = the directory a test lives in: tests/<area>/<domain>/<kind>/test_<capability>.py.
# The marker follows the directory, so a test cannot claim to be a unit test
# while it starts a database. CI selects kinds with -m (see tests/README.md).
TEST_KINDS = ("unit", "contract", "native", "live", "acceptance")


def pytest_collection_modifyitems(config, items):
    for item in items:
        parts = Path(str(item.fspath)).parts
        for kind in TEST_KINDS:
            if kind in parts:
                item.add_marker(getattr(pytest.mark, kind))
                break

