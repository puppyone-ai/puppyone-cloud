"""Deployment acceptance checks for the web /login page and deployed OpenAPI contracts (6.3)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import httpx
import pytest
import yaml

from src.infra.data_migrations.release import acceptance

ROOT = Path(__file__).resolve().parents[6]

VALID_LOGIN_HTML = """<!doctype html>
<html lang="en">
  <body>
    <main>
      <h1>Sign in to puppyone</h1>
      <form class="flex flex-col gap-3">
        <label for="email">Email</label>
        <input id="email" type="email" autocomplete="email" placeholder="Your email address" required />
        <button type="submit">Continue with email</button>
      </form>
    </main>
  </body>
</html>
"""

PASSWORD_LOGIN_HTML = """<!doctype html>
<html>
  <body>
    <form>
      <input type="text" autocomplete="username" />
      <input type="password" autocomplete="current-password" />
      <input type="submit" value="Sign in" />
    </form>
  </body>
</html>
"""


@pytest.mark.parametrize("html", [VALID_LOGIN_HTML, PASSWORD_LOGIN_HTML])
def test_login_page_acceptance_passes_for_rendered_login_form(html: str) -> None:
    seen: list[tuple[str, str, str | None]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, request.headers.get("authorization")))
        return httpx.Response(200, text=html, headers={"content-type": "text/html; charset=utf-8"})

    with httpx.Client(
        base_url="https://app.example.test", transport=httpx.MockTransport(respond)
    ) as client:
        result = acceptance.accept_login_page("https://app.example.test", client=client)

    assert result == {"login_page_ok": True}
    assert seen == [("GET", "/login", None)]


@pytest.mark.parametrize("status_code", [404, 500, 502, 503])
def test_login_page_acceptance_rejects_non_200_responses(status_code: int) -> None:
    with (
        httpx.Client(
            base_url="https://app.example.test",
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    status_code,
                    text=VALID_LOGIN_HTML,
                    headers={"content-type": "text/html; charset=utf-8"},
                )
            ),
        ) as client,
        pytest.raises(RuntimeError, match=f"login page HTTP {status_code}"),
    ):
        acceptance.accept_login_page("https://app.example.test", client=client)


def test_login_page_acceptance_rejects_non_html_payload() -> None:
    with (
        httpx.Client(
            base_url="https://app.example.test",
            transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"ok": True})),
        ) as client,
        pytest.raises(RuntimeError, match="did not return HTML"),
    ):
        acceptance.accept_login_page("https://app.example.test", client=client)


@pytest.mark.parametrize(
    "html",
    [
        "<html><body><div class='spinner'>Loading...</div></body></html>",
        "<html><body><h1>Application error: a client-side exception has occurred</h1></body></html>",
        "<html><body><form><input type='search' /><button type='submit'>Search</button></form></body></html>",
        "<html><body><form><input type='email' /><button type='button'>No submit</button></form></body></html>",
        "<html><body><input type='email' /><button type='submit'>Outside form</button></body></html>",
    ],
)
def test_login_page_acceptance_rejects_html_without_a_login_form(html: str) -> None:
    with (
        httpx.Client(
            base_url="https://app.example.test",
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200, text=html, headers={"content-type": "text/html; charset=utf-8"}
                )
            ),
        ) as client,
        pytest.raises(RuntimeError, match="did not render a login form"),
    ):
        acceptance.accept_login_page("https://app.example.test", client=client)


def test_login_page_acceptance_rejects_non_http_url() -> None:
    with pytest.raises(ValueError, match="http\\(s\\) URL"):
        acceptance.accept_login_page("not-a-url")


def test_openapi_contracts_acceptance_matches_parameters_and_enum_variants(tmp_path: Path) -> None:
    manifest_4_1 = tmp_path / "cloud-api-usage.json"
    manifest_4_1.write_text(
        json.dumps(
            {
                "endpoints": [
                    {"method": "POST", "path": "/api/v1/auth/login"},
                    {"method": "GET", "path": "/api/v1/projects/{param}/access/sessions"},
                ]
            }
        ),
        encoding="utf-8",
    )
    manifest_4_3 = {
        "version": "0.5.1",
        "endpoints": [
            {"method": "GET", "path": "/api/v1/projects/{param}/workbench"},
        ],
    }
    schema = {
        "openapi": "3.1.0",
        "paths": {
            "/api/v1/auth/login": {"post": {}},
            "/api/v1/projects/{project_id}/workbench": {"get": {}},
            "/api/v1/projects/{project_id}/access/{collection}": {
                "get": {
                    "parameters": [
                        {
                            "name": "collection",
                            "in": "path",
                            "required": True,
                            "schema": {"type": "string", "enum": ["sessions", "tokens"]},
                        }
                    ]
                }
            },
        },
    }

    with httpx.Client(
        base_url="https://api.example.test",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=schema)),
    ) as client:
        receipt = acceptance.accept_openapi_contracts(client, [manifest_4_1, manifest_4_3])

    assert receipt == {
        "openapi_contracts_verified": True,
        "openapi_manifests_checked": 2,
        "openapi_endpoints_checked": 3,
    }


def test_openapi_contracts_acceptance_fails_when_required_endpoint_is_missing() -> None:
    schema = {
        "openapi": "3.1.0",
        "paths": {
            "/api/v1/auth/login": {"post": {}},
        },
    }
    manifest = {
        "version": "0.5.1",
        "endpoints": [
            {"method": "POST", "path": "/api/v1/auth/login"},
            {"method": "GET", "path": "/api/v1/projects/{param}/workbench"},
        ],
    }
    with (
        httpx.Client(
            base_url="https://api.example.test",
            transport=httpx.MockTransport(lambda _: httpx.Response(200, json=schema)),
        ) as client,
        pytest.raises(RuntimeError, match="GET /api/v1/projects/\\{param\\}/workbench"),
    ):
        acceptance.accept_openapi_contracts(client, [manifest])


@pytest.mark.parametrize(
    "response,expected",
    [
        (httpx.Response(503, text="unavailable"), "OpenAPI HTTP 503"),
        (httpx.Response(200, text="<html>not json</html>"), "invalid JSON"),
        (httpx.Response(200, json={"openapi": "3.1.0", "paths": {}}), "contains no paths"),
    ],
)
def test_openapi_contracts_acceptance_rejects_broken_openapi_responses(
    response: httpx.Response, expected: str
) -> None:
    manifest = {"endpoints": [{"method": "GET", "path": "/api/v1/health"}]}
    with (
        httpx.Client(
            base_url="https://api.example.test",
            transport=httpx.MockTransport(lambda _: response),
        ) as client,
        pytest.raises(RuntimeError, match=expected),
    ):
        acceptance.accept_openapi_contracts(client, [manifest])


def test_openapi_contracts_acceptance_rejects_empty_manifest_list() -> None:
    with (
        httpx.Client(
            base_url="https://api.example.test",
            transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"paths": {"/a": {}}})),
        ) as client,
        pytest.raises(RuntimeError, match="No OpenAPI contract manifests"),
    ):
        acceptance.accept_openapi_contracts(client, [])


def test_default_released_client_manifests_match_current_backend_openapi() -> None:
    from src.main import app

    manifests = acceptance.default_openapi_contract_paths()
    assert manifests == acceptance.default_openapi_contract_paths(ROOT)
    assert manifests, "Expected checked-in released client manifests for 4.3"
    schema = app.openapi()

    with httpx.Client(
        base_url="https://api.example.test",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=schema)),
    ) as client:
        receipt = acceptance.accept_openapi_contracts(client, manifests)

    assert receipt["openapi_contracts_verified"] is True
    assert receipt["openapi_manifests_checked"] == len(manifests)
    assert receipt["openapi_endpoints_checked"] >= 70


@pytest.mark.parametrize("broken", ["login", "openapi"])
def test_accept_runs_login_and_openapi_checks_before_authenticated_mutations(
    monkeypatch: pytest.MonkeyPatch, broken: str
) -> None:
    seen: list[tuple[str, str, str]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.host, request.url.path))
        assert "authorization" not in {k.lower() for k in request.headers}
        if request.url.host == "web.example.test":
            assert request.url.path == "/login"
            if broken == "login":
                return httpx.Response(500, text="boom", headers={"content-type": "text/html"})
            return httpx.Response(
                200, text=VALID_LOGIN_HTML, headers={"content-type": "text/html; charset=utf-8"}
            )
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ready"})
        if request.url.path == "/openapi.json":
            paths = {"/api/v1/auth/login": {"post": {}}} if broken != "openapi" else {"/other": {"get": {}}}
            return httpx.Response(200, json={"openapi": "3.1.0", "paths": paths})
        raise AssertionError(f"Unexpected post-failure request: {request.method} {request.url}")

    real_client = httpx.Client
    monkeypatch.setattr(
        acceptance.httpx,
        "Client",
        lambda **kw: real_client(transport=httpx.MockTransport(respond), **kw),
    )
    config = {
        "api_url": "https://api.example.test",
        "web_url": "https://web.example.test",
        "openapi_contract_paths": [
            {"version": "0.5.1", "endpoints": [{"method": "POST", "path": "/api/v1/auth/login"}]}
        ],
        "email": "owner@example.test",
        "password": "fixture",
        "org_id": "org",
    }
    expected_error = "login page HTTP 500" if broken == "login" else "missing 1 required client"
    with pytest.raises(RuntimeError, match=expected_error):
        acceptance.accept(config)

    assert ("POST", "api.example.test", "/api/v1/auth/login") not in seen
    assert ("POST", "api.example.test", "/api/v1/projects/") not in seen


def test_release_actions_wires_web_url_and_openapi_contracts(tmp_path: Path) -> None:
    script = ROOT / "supabase/releases/github_actions.py"
    spec = importlib.util.spec_from_file_location("release_actions_6_3", script)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)

    release_config = {
        "format_version": 1,
        "environment": "staging",
        "railway_token": "fixture-token",
        "railway": {
            "project_id": "project",
            "environment_id": "environment",
            "services": {role: {"id": role} for role in module.ROLES},
        },
        "redis_url": "redis://localhost:6379/0",
        "migration_environment": {},
        "frontend_build_args": {},
        "acceptance": {
            "api_url": "https://api.example.test",
            "org_id": "org",
            "email": "release@example.test",
            "password": "fixture-password",
        },
    }
    prepared_path = module.prepare(
        {
            "TARGET_ENVIRONMENT": "staging",
            "RELEASE_WEB_REVISION": "a" * 40,
            "GITHUB_REPOSITORY": "puppyone-ai/puppyone-cloud",
            "GITHUB_REF": "refs/heads/qubits",
            "GITHUB_EVENT_NAME": "push",
            "RELEASE_CONFIG_JSON": json.dumps(release_config),
            "DATABASE_URL": "postgresql://protected-database",
            "SUPABASE_URL": "https://protected.example.test",
            "SUPABASE_PROJECT_ID": "protected-project",
            "SUPABASE_SERVICE_ROLE_KEY": "protected-key",
            "NEXT_PUBLIC_APP_URL": "https://qubits.example.test",
            "RUNNER_TEMP": str(tmp_path),
        }
    )
    prepared = json.loads(prepared_path.read_text(encoding="utf-8"))
    assert prepared["acceptance"]["web_url"] == "https://qubits.example.test"
    assert prepared["acceptance"]["openapi_contracts"] is True

    workflow = yaml.safe_load((ROOT / ".github/workflows/_environment-release.yml").read_text())
    config_step = next(
        step for step in workflow["jobs"]["release"]["steps"] if step.get("id") == "configuration"
    )
    assert config_step["env"]["NEXT_PUBLIC_APP_URL"] == "${{ vars.NEXT_PUBLIC_APP_URL }}"
