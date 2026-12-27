"""Access the exact Web artifact selected by CI or the companion checkout."""

import hashlib
import json
import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]


# Web moved out of Cloud. CI exports a disposable fixture using checkout-web.sh.
def web_checkout() -> Path:
    explicit = os.environ.get("PUPPYONE_WEB_CONTEXT")
    if explicit:
        return Path(explicit).resolve()
    if (REPO_ROOT / "frontend").is_dir():
        return REPO_ROOT / "frontend"
    name = REPO_ROOT.name.replace("puppyone-cloud", "puppyone")
    return REPO_ROOT.parent / name / "web"


FRONTEND_ROOT = web_checkout()
PACKAGE = "packages/client-wasm"


def client_requests(root: Path) -> dict | None:
    """Modern Web exposes the Rust catalog to tests, never to the view layer."""
    package = root / PACKAGE
    if not package.exists() and not (root / "client/bindings/runtime.ts").exists():
        return None  # Previous Web release. Its request sites are TypeScript URLs.
    manifest = json.loads((package / "manifest.json").read_bytes())
    for name in ("requests.json", "operations.ts", "client_core_bg.wasm"):
        actual = hashlib.sha256((package / name).read_bytes()).hexdigest()
        assert actual == manifest[f"{PACKAGE}/{name}"], f"Stale Web artifact: {name}"
    catalog = json.loads((package / "requests.json").read_bytes())
    assert catalog["schemaVersion"] == 1
    assert catalog["cloud"] and catalog["server"]
    assert not catalog["cloud"].keys() & catalog["server"].keys()
    return catalog
