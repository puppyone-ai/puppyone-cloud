"""ADR-025 decision D, guarded without a database: whatever migration last
defines the device revoke command, removing a computer deletes its chat records
in the same command. (The native test
``test_only_the_owner_has_a_computers_records_and_removing_it_deletes_them``
proves the behaviour on PostgreSQL; this keeps a later redefinition honest
where the native tests do not run.)"""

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


def test_removing_a_computer_deletes_its_chat_records():
    name, body = latest_revoke_body()
    statements = re.sub(r"\s+", " ", body)
    assert "DELETE FROM public.host_chat_record_sessions WHERE device_id=p_device" in statements, name
    # The deletion happens only once the device was really revoked.
    assert statements.index("IF NOT FOUND THEN RETURN false") < statements.index(
        "host_chat_record_sessions"), name


def test_events_follow_their_session():
    tables = (MIGRATIONS / "20261210010000_expand_host_chat_records.sql").read_text()
    events = tables[tables.index("CREATE TABLE public.host_chat_record_events"):]
    events = events[: events.index(");")]
    assert re.search(
        r"REFERENCES public\.host_chat_record_sessions\(device_id, id\) ON DELETE CASCADE", events)
