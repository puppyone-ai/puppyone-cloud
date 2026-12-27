from src.config import Settings


def test_default_settings_ignore_developer_dotenv(monkeypatch, tmp_path) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PUBLIC_URL", raising=False)
    monkeypatch.delenv("PUPPYONE_PUBLIC_URL_OVERRIDE", raising=False)
    local_url = "https://developer.invalid"
    (tmp_path / ".env").write_text(f"PUBLIC_URL={local_url}\n", encoding="utf-8")

    assert Settings().PUBLIC_URL == Settings(_env_file=None).PUBLIC_URL
    assert Settings(_env_file=tmp_path / ".env").PUBLIC_URL.rstrip("/") == local_url


def test_managed_runtime_public_url_override_wins_over_dotenv(
    monkeypatch,
    tmp_path,
) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        'PUBLIC_URL="https://production.example.com/"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("PUPPYONE_PUBLIC_URL_OVERRIDE", "http://localhost:9090")

    settings = Settings(_env_file=env_file)

    assert settings.PUBLIC_URL == "http://localhost:9090"
