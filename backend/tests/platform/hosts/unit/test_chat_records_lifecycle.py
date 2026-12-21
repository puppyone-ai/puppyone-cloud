"""Revoking access blocks credentials and connections independently of data retention."""

import re
from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parents[5] / "supabase" / "migrations"
DEFINITION = re.compile(
    r"CREATE (?:OR REPLACE )?FUNCTION public\.host_device_revoke\s*\(.*?\$\$(.*?)\$\$",
    re.DOTALL | re.IGNORECASE,
)


def latest_revoke_body() -> tuple[str, str]:
    latest = None
    for path in sorted(MIGRATIONS.glob("*.sql")):
        for match in DEFINITION.finditer(path.read_text()):
            latest = (path.name, match.group(1))
    assert latest, "host_device_revoke is defined by a migration"
    return latest


def test_revoking_a_computer_does_not_purge_chats_or_session_bindings():
    name, body = latest_revoke_body()
    statements = re.sub(r"\s+", " ", body.lower())
    assert "state='revoked'" in statements, name
    assert "delete from public.host_connections" in statements, name
    assert "host_chat_record" not in statements and "host_device_sessions" not in statements, name


def test_events_follow_their_session():
    tables = (MIGRATIONS / "20261210010000_expand_host_chat_records.sql").read_text()
    events = tables[tables.index("CREATE TABLE public.host_chat_record_events"):]
    events = events[: events.index(");")]
    assert re.search(
        r"REFERENCES public\.host_chat_record_sessions\(device_id, id\) ON DELETE CASCADE", events)
