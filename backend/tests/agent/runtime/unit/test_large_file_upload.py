"""Exercise the unprivileged workbench file helper in a private workspace."""

import base64
import hashlib
import os
import runpy
from pathlib import Path
from uuid import uuid4

import pytest

from src.platform.access.adapters.api.workbench_router import FileUploadChunk

HELPER = Path(__file__).parents[4] / "agent-worker" / "workbench-files.py"
CHUNK = 4 * 1024 * 1024


@pytest.fixture
def worker(tmp_path):
    helper = runpy.run_path(str(HELPER))
    root = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        yield lambda request: helper["execute"](root, request), helper["Conflict"]
    finally:
        for entry in helper["uploads"].values():
            entry["file"].close()
        os.close(root)


def chunk(total, size, *, offset=0, name="video.bin", key=None):
    return dict(
        action="upload_chunk",
        path=name,
        upload_id=key or str(uuid4()),
        total_bytes=total,
        offset=offset,
        content_base64=base64.b64encode(b"z" * size).decode(),
    )


def test_no_partial_target_and_ordered_no_clobber_publication(tmp_path, worker):
    execute, conflict = worker
    total = CHUNK + 9
    first = chunk(total, CHUNK)
    final = chunk(total, 9, offset=CHUNK, key=first["upload_id"])
    path = tmp_path / first["path"]
    with pytest.raises(ValueError):
        execute(final)
    assert execute(first) == {"size": CHUNK}
    assert not path.exists()
    with pytest.raises(ValueError):
        execute({**final, "path": "redirect"})
    with pytest.raises(ValueError):
        execute({**final, "total_bytes": total + 1})
    assert execute(final) == {"size": total, "revision": hashlib.sha256(b"z" * total).hexdigest()}
    assert path.read_bytes() == b"z" * total
    with pytest.raises(conflict):
        execute(first)
    assert [*tmp_path.iterdir()] == [path]


def test_concurrent_file_creation_wins(tmp_path, worker):
    execute, _ = worker
    first = chunk(CHUNK + 1, CHUNK)
    execute(first)
    path = tmp_path / first["path"]
    path.write_bytes(b"existing")
    with pytest.raises(FileExistsError):
        execute(chunk(CHUNK + 1, 1, offset=CHUNK, key=first["upload_id"]))
    assert path.read_bytes() == b"existing"


def test_strict_decimal_ceiling_and_exact_chunk_size(worker):
    execute, _ = worker
    body = chunk(1_000_000_000, CHUNK)
    body.pop("action")
    assert FileUploadChunk.model_validate(body).total_bytes == 1_000_000_000
    with pytest.raises(ValueError):
        FileUploadChunk.model_validate({**body, "total_bytes": 1_000_000_001})
    with pytest.raises(ValueError):
        execute(chunk(1_000_000_001, CHUNK))
    with pytest.raises(ValueError):
        execute(chunk(CHUNK * 2, 17))
