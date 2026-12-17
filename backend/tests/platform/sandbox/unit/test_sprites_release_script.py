"""Unit tests for backend/scripts/sprites_image_release.py."""

import base64
import io
import json
import sys
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parents[4] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import sprites_image_release  # noqa: E402


class _FakeResponse:
    def __init__(self, body: bytes):
        self._buf = io.BytesIO(body)

    def read(self) -> bytes:
        return self._buf.read()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_prepull_image_creates_and_deletes_disposable_smoke_sprite():
    seen = []

    def opener(req, timeout=60):
        body = json.loads(req.data.decode("utf-8")) if req.data else None
        seen.append((req.get_method(), req.full_url, dict(req.header_items()), body))
        if req.get_method() == "POST":
            return _FakeResponse(b'{"type":"pulling"}\n{"type":"started"}\n')
        return _FakeResponse(b"")

    ref = "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "a" * 64
    encoded_auth = base64.b64encode(b"fixture-user:fixture-pass").decode()
    result = sprites_image_release.prepull_image(
        ref,
        token="spr-tok",
        api_version="2026-12-01",
        image_auth=encoded_auth,
        opener=opener,
    )
    assert result["state"] == "warmed"
    assert [m for m, *_ in seen] == ["POST", "DELETE"]
    post_headers = {k.lower(): v for k, v in seen[0][2].items()}
    assert post_headers["authorization"] == "Bearer spr-tok"
    assert post_headers["sprites-api-version"] == "2026-12-01"
    assert seen[0][3]["config"]["image_url"] == ref
    assert seen[0][3]["config"]["image_auth"] == encoded_auth
    assert seen[0][3]["config"]["ephemeral_disk"] is True
    assert seen[1][1].endswith(f"/v1/sprites/{result['smoke_sprite']}")


def test_prepull_image_cleans_up_even_when_ndjson_reports_error():
    methods = []

    def opener(req, timeout=60):
        methods.append(req.get_method())
        if req.get_method() == "POST":
            return _FakeResponse(b'{"type":"error","message":"pull failed"}\n')
        return _FakeResponse(b"")

    with pytest.raises(sprites_image_release.ReleaseError, match="NDJSON"):
        sprites_image_release.prepull_image(
            "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "b" * 64,
            token="spr-tok",
            opener=opener,
        )
    assert methods == ["POST", "DELETE"]
