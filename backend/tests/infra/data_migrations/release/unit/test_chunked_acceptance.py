"""Exercise the release probe through the same native helper as the sandbox."""

import os
import runpy
from pathlib import Path

import pytest

from src.infra.data_migrations.release.acceptance import accept_chunked_upload


@pytest.mark.parametrize("broken", [None, "size", "partial", "revision", "readback"])
def test_chunked_probe_rejects_bad_receipts_and_content(tmp_path, broken):
    worker = Path(__file__).parents[5] / "agent-worker" / "workbench-files.py"
    helper = runpy.run_path(str(worker))
    root = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    names = set()

    def call(method, path, *, params, json=None):
        assert path.startswith("/projects/fixture/workbench/")
        assert params["generation"] == "g"
        if method == "PUT":
            names.add(json["path"])
            result = helper["execute"](root, dict(json, action="upload_chunk"))
            if broken == "size":
                result["size"] -= 1
            if broken == "revision":
                result["revision"] = "wrong"
            return result
        if method == "GET" and path.endswith("/files"):
            if broken == "partial":
                return {"entries": [{"name": next(iter(names))}]}
            return helper["execute"](root, {"action": "list", "path": ""})
        if method == "GET":
            assert params["path"] in names
            if broken == "readback":
                return {"content_base64": "AAAA"}
            return helper["execute"](root, {"action": "read", "path": params["path"]})
        assert method == "POST" and json == {"action": "remove", "path": next(iter(names))}
        return helper["execute"](root, json)

    try:
        if broken:
            with pytest.raises(RuntimeError, match="Chunked upload"):
                accept_chunked_upload(call, "fixture", "g")
        else:
            assert accept_chunked_upload(call, "fixture", "g") == {
                "chunked_upload_verified": True,
                "chunked_upload_bytes": 4_194_320,
            }
            assert len(names) == 1 and not list(tmp_path.iterdir())
    finally:
        for pending in helper["uploads"].values():
            pending["file"].close()
        os.close(root)
