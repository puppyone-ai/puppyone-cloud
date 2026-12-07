"""Archived Sprites 1 bundle helpers kept only for legacy fallback reference.

New Cloud Computers always run on Sprites 2 (``api/v2.py``) using digest-pinned
OCI images; this module is never invoked on the Sprites 2 allocation path.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from src.config import settings

MAX_BUNDLE_BYTES = 256 * 1024 * 1024


def load_legacy_bundle(artifact: str) -> bytes:
    """Verify and read an archived Sprites 1 local worker bundle."""
    path = Path(settings.CLOUD_AGENT_SPRITES_BUNDLE)
    if not path.is_file() or path.stat().st_size > MAX_BUNDLE_BYTES:
        raise ValueError("Sprites requires a worker bundle of at most 256 MiB")
    with path.open("rb") as stream:
        data = stream.read(MAX_BUNDLE_BYTES + 1)
    if len(data) > MAX_BUNDLE_BYTES:
        raise ValueError("Sprites worker bundle exceeds 256 MiB")
    if "sha256:" + hashlib.sha256(data).hexdigest() != artifact:
        raise ValueError("Sprites worker bundle digest mismatch")
    return data
