"""The two V2 targets share their provider, never their publication pin."""

import pytest


@pytest.fixture
def release(monkeypatch):
    from pathlib import Path

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[4] / "scripts"))
    import sprites_image_release as script

    return script


def manifest(profile):
    return {
        "runtime_protocol": 1,
        "file_protocol": 1,
        "build_id": "a" * 64,
        "profile": profile,
        "capabilities": [
            "workspace_lifecycle",
            "native_files",
            "file_watch",
            "workspace_shell",
            "desktop",
            "screen_stream",
            "browser",
            "puppyone_host",
        ],
    }


@pytest.mark.parametrize(
    ("deployment", "profile", "variable"),
    [
        ("sprites_v2_isolated", "base", "CLOUD_AGENT_SPRITES_IMAGE"),
        ("sprites_v2_single", "desktop", "CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE"),
    ],
)
def test_refresh_only_selected_pin(release, monkeypatch, deployment, profile, variable):
    tags = []
    commands = []
    for name in ["RAILWAY_TOKEN", "RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID"]:
        monkeypatch.setenv(name, "fixture")
    monkeypatch.setenv("RAILWAY_SANDBOX_IMAGE_SERVICES", "api,worker")
    monkeypatch.setattr(release, "read_manifest", lambda image: manifest(profile))
    monkeypatch.setattr(release, "run", lambda *args: commands.append(args))
    monkeypatch.setattr(release, "publish", lambda *_: ("r@sha256:" + "b" * 64, True))
    monkeypatch.setattr(release, "Railway", lambda *_, variable: tags.append(variable) or variable)

    def pin(railway, services, reference, *, same_repository):
        assert railway == variable and same_repository
        return {"state": "pinned", "services": dict.fromkeys(services)}

    monkeypatch.setattr(release, "pin_all", pin)
    args = ["--image", "candidate", "--registry-repo", "r", "--summary", ""]
    if deployment == "sprites_v2_single":
        args.extend(["--deployment", deployment])
    assert release.main(args) == 0
    assert tags == [variable]
    if deployment == "sprites_v2_single":
        assert "--network=none" in commands[0]
        assert "sprites-mount.mjs" in commands[0][-1]
        assert "runuser -u node -- test -w /home/node/.cache" in commands[0][-1]
        assert "workbench-host-export.mjs" in commands[0][-1]


def test_verify_single_never_publishes_or_relabels_old_images(release, monkeypatch):
    args = ["--image", "candidate", "--verify-only", "--deployment", "sprites_v2_single"]
    for name in ("publish", "prepull_image", "pin_all", "Railway"):
        monkeypatch.setattr(release, name, lambda *_a, **_kw: pytest.fail("external write"))
    monkeypatch.setattr(release, "read_manifest", lambda _: manifest("base"))
    with pytest.raises(release.ReleaseError, match="another sandbox profile"):
        release.main(args)
    monkeypatch.setattr(release, "read_manifest", lambda _: manifest("desktop"))

    def invalid_layout(*_):
        raise release.ReleaseError("unexpected export service")

    monkeypatch.setattr(release, "run", invalid_layout)
    with pytest.raises(release.ReleaseError, match="unexpected export"):
        release.main(args)
    monkeypatch.setattr(release, "run", lambda *_: "")
    assert release.main(args) == 0
    with pytest.raises(SystemExit):
        release.main([*args, "--prepull"])
