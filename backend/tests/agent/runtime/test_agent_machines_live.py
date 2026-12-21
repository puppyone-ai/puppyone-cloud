"""External Agent machines: coming back to them, and what they cannot reach.

Real machines, real SSH and the real Git host. Docker runs the lifecycle case in
CI.
"""

import asyncio
import json

import pytest

from src.platform.access.grant_repository import AccessRepository, GrantRepository
from src.platform.access.grants import GrantService
from src.platform.access.sessions import AccessSessions
from src.platform.workspace import lifecycle as lifecycle_module
from tests.agent.runtime.test_access_lifecycle import issue as issue_registered
from tests.agent.runtime.test_access_lifecycle import setup_access
from tests.agent.runtime.test_hosted_ssh_live import (  # noqa: F401
    PROVIDER,
    agent_machines,
    connect,
    issue,
    live,
    until_released,
)
from tests.agent.runtime.support import native_write
from tests.agent.runtime.support import prepared as prepared_fixture

prepared = prepared_fixture
pytestmark = [pytest.mark.integration, pytest.mark.asyncio]


def authorities(live):  # noqa: F811
    client = live.service.grants.client
    live.service.authority = GrantService(GrantRepository(client))
    live.service.sessions = AccessSessions(AccessRepository(client))


async def enroll(live):  # noqa: F811
    """One approved Agent and the machine its grant now points at."""
    context = await asyncio.to_thread(setup_access, live.db, live.args, workspace=live.row)
    machine = json.loads(
        await asyncio.to_thread(
            live.db.sql,
            f"SELECT to_jsonb(public.access_grant_agent_workspace('{context['grant']}'))",
        )
    )
    return context, machine


async def start(live, row):  # noqa: F811
    return await asyncio.wait_for(
        live.workspace.ensure_running(
            {"user_id": row["user_id"], "project_id": row["project_id"]}, row
        ),
        300,
    )


async def shell(live, context, command):  # noqa: F811
    """One Agent session; each renewal rotates the Agent's key, as the CLI does."""
    ticket, next_key, _ = await asyncio.to_thread(
        issue_registered,
        live.db,
        context,
        channel="ssh",
        public_key=live.key.export_public_key().decode().strip(),
    )
    context["secret"] = next_key
    async with await connect(live, {**ticket, "username": ticket["id"]}) as conn:
        result = await conn.run(command, check=False)
    await until_released(live, ticket["id"])
    return result


async def until_state(live, identity, state, timeout=240):  # noqa: F811
    async with asyncio.timeout(timeout):
        while True:
            row = await asyncio.to_thread(live.workspace.repository.get, identity)
            if row["state"] == state:
                return row
            await asyncio.sleep(1)


async def until_reclaimed(live, identity, timeout=240):  # noqa: F811
    """Maintenance takes the oldest due machines a batch at a time, repeatedly.

    Other machines can fill one batch, so a single pass proves nothing here.
    """
    async with asyncio.timeout(timeout):
        while True:
            await live.workspace.lifecycle.reap()
            row = await asyncio.to_thread(live.workspace.repository.get, identity)
            if row["state"] == "retired":
                return row
            await asyncio.sleep(1)


async def put_to_sleep(live, identity):  # noqa: F811
    """What maintenance does to an idle machine; its own loop may get there first."""
    await asyncio.to_thread(
        live.db.sql,
        f"UPDATE cloud_workbenches SET last_activity_at=now()-interval '1 day' WHERE id='{identity}'",
    )
    repository = live.workspace.repository
    row = await asyncio.to_thread(repository.get, identity)
    claimed = await asyncio.to_thread(repository.idle, row)
    if claimed["acquired"]:
        await live.workspace.lifecycle.pause(claimed["workbench"])
    return await until_state(live, identity, "paused")


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
async def test_an_agent_comes_back_to_its_work_after_sleep_and_after_reclaim(prepared, live):  # noqa: F811
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    async with agent_machines(live, case.publication.transport):
        first = await start(live, machine)
        wrote = await shell(live, context, "printf 'kept\\n' > agent.md")
        assert wrote.exit_status == 0, wrote.stderr

        slept = await put_to_sleep(live, machine["id"])
        assert slept["unpublished_changes"] is False

        woken = await start(live, slept)
        assert woken["generation"] == first["generation"]
        assert woken["resource"]["resource_id"] == first["resource"]["resource_id"]
        read = await shell(live, context, "cat agent.md")
        assert read.stdout == b"kept\n", read.stderr

        retired = await reclaim(live, machine["id"])
        rebuilt = await start(live, retired)
        assert rebuilt["id"] == machine["id"]
        assert rebuilt["generation"] != first["generation"]
        assert rebuilt["resource"]["resource_id"] != first["resource"]["resource_id"]
        assert rebuilt["target_ref"] == first["target_ref"]
        assert rebuilt["resource"].get("app") == first["resource"].get("app")
        read = await shell(live, context, "cat agent.md seed.md")
        assert read.stdout == b"kept\nseed", read.stderr


async def reclaim(live, identity):  # noqa: F811
    """Sleep past retention, then let maintenance destroy a machine whose work is saved.

    One sweep takes the 20 oldest rows, so this row goes first of those left by other tests.
    """
    await put_to_sleep(live, identity)
    await asyncio.to_thread(
        live.db.sql,
        f"""UPDATE cloud_workbenches SET paused_at=now()-interval '8 days',
        maintenance_after=now()-interval '10 years' WHERE id='{identity}'""",
    )
    # Other machines can fill one maintenance batch, so reap until this one is taken.
    return await until_reclaimed(live, identity)


def fresh_tip(case, ref):
    grant = case.admission.authorization.resolve_project_grant(case.project, case.user)
    return case.publication.transport.describe(case.project, grant, target_ref=ref)["expected_oid"]


async def sleep_until_settled(live, identity):  # noqa: F811
    """A pause always ends, whatever the Agent left behind."""
    await asyncio.to_thread(
        live.db.sql,
        f"UPDATE cloud_workbenches SET last_activity_at=now()-interval '1 day' WHERE id='{identity}'",
    )
    repository = live.workspace.repository
    claimed = await asyncio.to_thread(
        repository.idle, await asyncio.to_thread(repository.get, identity)
    )
    assert claimed["acquired"], claimed
    await live.workspace.lifecycle.pause(claimed["workbench"])
    return await asyncio.to_thread(repository.get, identity)


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
@pytest.mark.parametrize(
    "command",
    [
        "git switch -c feature",
        "git checkout -b feature",
        "git checkout --detach",
        "git checkout HEAD~0",
        "git rebase HEAD",
        "git worktree add ../elsewhere",
    ],
)
async def test_a_refused_command_changes_nothing_and_the_machine_still_sleeps(
    prepared,
    live,  # noqa: F811
    command,
):
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    async with agent_machines(live, case.publication.transport):
        await start(live, machine)
        wrote = await shell(live, context, "printf 'work\\n' > agent.md")
        assert wrote.exit_status == 0, wrote.stderr
        before = await shell(live, context, "cat .git/HEAD; git status --porcelain")
        refused = await shell(live, context, command)
        assert refused.exit_status != 0
        assert b"stays on one branch" in refused.stderr, refused.stderr
        after = await shell(live, context, "cat .git/HEAD; git status --porcelain")
        assert after.stdout == before.stdout

        slept = await sleep_until_settled(live, machine["id"])
        assert slept["state"] == "paused"
        assert slept["save_status"] == "saved"
        assert slept["unpublished_changes"] is False


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
async def test_the_task_user_cannot_unlock_or_rewrite_head(prepared, live):  # noqa: F811
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    async with agent_machines(live, case.publication.transport):
        await start(live, machine)
        for command in (
            "printf 'ref: refs/heads/x\\n' > .git/HEAD",
            "rm -f .git/HEAD",
            "mv .git/HEAD .git/moved",
            "chattr -i .git/HEAD",
        ):
            attempt = await shell(live, context, command)
            assert attempt.exit_status != 0, command
        head = await shell(live, context, "cat .git/HEAD")
        assert head.stdout.strip().decode() == "ref: " + machine["target_ref"]


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
@pytest.mark.parametrize(
    "command",
    [
        # What an Agent can leave behind, past the one-branch gate; none of it may stop
        # the machine from sleeping.
        "printf 'two\\n' > agent.md && : > .git/index.lock",
        "printf 'two\\n' > agent.md && /usr/bin/git switch -c feature",
    ],
)
async def test_a_damaged_checkout_is_still_saved(prepared, live, command):  # noqa: F811
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    async with agent_machines(live, case.publication.transport):
        await start(live, machine)
        await shell(live, context, command)
        slept = await sleep_until_settled(live, machine["id"])
        assert slept["state"] == "paused"
        assert slept["save_status"] == "saved", slept["save_error"]


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
async def test_a_save_that_cannot_run_lets_the_machine_sleep_and_the_agent_return(
    prepared,
    live,  # noqa: F811
    monkeypatch,
):
    monkeypatch.setattr(lifecycle_module, "SAVE_RETRY_SECONDS", 0)
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    async with agent_machines(live, case.publication.transport):
        first = await start(live, machine)
        moved = await shell(live, context, "printf 'kept\\n' > agent.md && mv .git .git-moved")
        assert moved.exit_status == 0, moved.stderr

        slept = await sleep_until_settled(live, machine["id"])
        assert slept["state"] == "paused"
        assert slept["save_status"] == "failed"
        assert slept["unpublished_changes"] is True

        woken = await start(live, slept)
        assert woken["generation"] == first["generation"]
        read = await shell(live, context, "cat agent.md")
        assert read.stdout == b"kept\n", read.stderr


@pytest.mark.parametrize("prepared", ["native"], indirect=True)
async def test_rewritten_history_still_reaches_the_branch_as_a_fast_forward(
    prepared,
    live,  # noqa: F811
):
    case = prepared
    await native_write(case, "seed.md", b"seed")
    authorities(live)
    context, machine = await enroll(live)
    identity = "-c user.name=a -c user.email=a@a.invalid"
    async with agent_machines(live, case.publication.transport):
        await start(live, machine)
        wrote = await shell(
            live,
            context,
            f"printf 'one\\n' > agent.md && git add -A && git {identity} commit -qm first",
        )
        assert wrote.exit_status == 0, wrote.stderr
        slept = await sleep_until_settled(live, machine["id"])
        assert slept["save_status"] == "saved", slept["save_error"]
        first = await asyncio.to_thread(fresh_tip, case, slept["target_ref"])

        await start(live, slept)
        amended = await shell(
            live,
            context,
            f"printf 'two\\n' > agent.md && git add -A && git {identity} commit -q --amend -m re",
        )
        assert amended.exit_status == 0, amended.stderr
        local = await shell(live, context, "git rev-parse HEAD; git status --porcelain")

        slept = await sleep_until_settled(live, machine["id"])
        assert slept["save_status"] == "saved", slept["save_error"]
        second = await asyncio.to_thread(fresh_tip, case, slept["target_ref"])
        assert second != first

        # The Agent finds its own repository exactly as it left it.
        await start(live, slept)
        back = await shell(live, context, "git rev-parse HEAD; git status --porcelain")
        assert back.stdout == local.stdout
