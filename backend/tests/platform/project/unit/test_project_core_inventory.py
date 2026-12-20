"""Run the preflight query on synthetic legacy rows without database credentials."""

import sqlite3
from pathlib import Path


def test_core_inventory_counts_computers_once_and_reports_ambiguous_rows():
    sql = (Path(__file__).resolve().parents[5] / "scripts/testing/core_model_inventory.sql").read_text()
    with sqlite3.connect(":memory:") as db:
        db.row_factory = sqlite3.Row
        db.executescript("""
            ATTACH DATABASE ':memory:' AS public;
            CREATE TABLE public.organizations(id text);
            CREATE TABLE public.profiles(user_id text, default_org_id text);
            CREATE TABLE public.org_members(org_id text, user_id text);
            CREATE TABLE public.projects(id text, org_id text, lifecycle_status text);
            INSERT INTO public.organizations VALUES ('a'),('b');
            INSERT INTO public.profiles VALUES ('alex','a'),('zoe','b'),('new',NULL);
            INSERT INTO public.org_members VALUES ('a','alex'),('b','alex'),('a','zoe'),
                ('a','zoe'),('old','zoe');
            INSERT INTO public.projects VALUES ('pc','a','initializing'),('pc2','a','ready'),
                ('pc3','b','deleting'),('pc4','old','ready');
            PRAGMA query_only = ON;
        """)
        assert dict(db.execute(sql).fetchone()) == {
            "organizations": 2, "accounts": 3, "multi_org_accounts": 1, "unassigned_accounts": 1,
            "invalid_defaults": 1, "duplicate_memberships": 1, "orphan_memberships": 1,
            "orphan_computers": 1, "occupied_slots": 3, "deleting_computers": 1,
        }
