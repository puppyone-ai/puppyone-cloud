"""One gateway process holds at most CHAT_APPS_WECOM_MAX_CONNECTIONS WeCom
long connections, so a second instance gets the rest."""

import asyncio

from src.platform.chat_apps.gateway import Gateway


class Repository:
    def __init__(self):
        self.claims = 0

    def gateway(self, action, worker, **payload):
        assert action == "claim_connection"
        self.claims += 1
        return None


def test_a_full_gateway_claims_no_more_wecom_connections():
    repository = Repository()
    gateway = Gateway(repository, None, {"wecom": object()}, max_wecom=2)

    async def run(held):
        return await gateway.connection_once(asyncio.Event(), held)

    assert asyncio.run(run({"a"})) is False and repository.claims == 1
    assert asyncio.run(run({"a", "b"})) is False and repository.claims == 1


def test_waking_a_project_happens_once_a_minute_per_owner_and_never_fails_the_question():
    calls = []

    async def wake(user, project):
        calls.append((user, project))
        if project == "p-broken":
            raise RuntimeError("provider down")

    gateway = Gateway(Repository(), None, {}, prewake=wake)

    async def run():
        for owner, project in (
            ("u1", "p1"),
            ("u1", "p1"),
            ("u2", "p1"),  # same project, different owner -> separate Personal Agent VM
            ("u1", "p2"),
            ("u1", "p-broken"),
        ):
            gateway._wake({"project_id": project, "owner_user_id": owner})
        await asyncio.gather(*gateway._wakes)

    asyncio.run(run())
    assert calls == [("u1", "p1"), ("u2", "p1"), ("u1", "p2"), ("u1", "p-broken")]
    assert gateway.stats["prewoken"] == 3 and gateway.stats["prewake_failed"] == 1


def test_workbench_waker_calls_open_personal_agent(monkeypatch):
    from src.platform.chat_apps.gateway import workbench_waker

    opened = []

    class FakeService:
        async def open_personal_agent(self, user, project):
            opened.append((user, project))

    monkeypatch.setattr(
        "src.platform.access.composition.build_workbench_service", lambda: FakeService()
    )
    wake = workbench_waker()
    asyncio.run(wake("u-owner", "p-1"))
    assert opened == [("u-owner", "p-1")]


def test_submit_passes_session_visibility_only_when_creating_a_new_session():
    from src.platform.chat_apps.dispatch import Decision

    submitted = []

    class Repo:
        def __init__(self, existing_session):
            self.existing_session = existing_session

        def gateway(self, action, worker, **payload):
            if action == "thread":
                return {"id": "t1", "agent_session_id": self.existing_session}
            return {"ok": True}

    class Agents:
        def submit(self, user_id, request, *, interactive=True):
            submitted.append((user_id, request, interactive))
            return {"id": "run-1", "session_id": request.session_id or "sess-new"}

    conv = {"id": "c1", "org_id": "o1", "project_id": "p1", "owner_user_id": "u1"}
    row = {"id": "in1", "fence": 1, "platform": "slack"}
    decision = Decision(
        "submit",
        "submitted",
        values={
            "thread_key": "th1",
            "fresh_session": False,
            "session_visibility": "project",
            "request_id": "00000000-0000-0000-0000-000000000001",
            "prompt": "hello",
        },
    )

    g_new = Gateway(Repo(None), Agents(), {})
    asyncio.run(g_new._submit(row, conv, decision, {}, object()))
    assert submitted[-1][1].session_visibility == "project"

    g_existing = Gateway(Repo("sess-old"), Agents(), {})
    asyncio.run(g_existing._submit(row, conv, decision, {}, object()))
    assert submitted[-1][1].session_visibility is None
