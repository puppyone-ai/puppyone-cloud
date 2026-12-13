"""Contract tests for nightly full database validation (10.1) and staging promotion gates (10.2).

These tests execute the actual shell and github-script logic embedded in
``.github/workflows/validate-migrations.yml``, ``.github/workflows/main-release-gate.yml``,
and ``.github/workflows/release-upgrade-rehearsal.yml`` against local fakes and a temporary
Git repository without touching GitHub or hosted databases.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml

REPOSITORY = Path(__file__).resolve().parents[5]
WORKFLOWS = REPOSITORY / ".github" / "workflows"


def _load_workflow(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def _trigger(workflow: dict) -> dict:
    return workflow.get("on", workflow.get(True))


# ---------------------------------------------------------------------------
# 10.1: Nightly full database validation on qubits
# ---------------------------------------------------------------------------


def test_validate_migrations_has_nightly_schedule_without_altering_pr_triggers() -> None:
    workflow = _load_workflow("validate-migrations.yml")
    trigger = _trigger(workflow)

    assert "pull_request" in trigger
    assert trigger["push"] == {"branches": ["qubits", "main"]}
    assert "workflow_dispatch" in trigger

    schedules = trigger.get("schedule")
    assert isinstance(schedules, list) and len(schedules) >= 1
    crons = [entry["cron"] for entry in schedules]
    # Standard 5-field daily cron: minute hour * * *
    assert any(re.fullmatch(r"\d{1,2}\s+\d{1,2}\s+\*\s+\*\s+\*", cron) for cron in crons), (
        f"Expected a daily 5-field cron schedule, got {crons!r}"
    )


@pytest.mark.parametrize(
    ("event", "base", "ref", "expected_profile"),
    [
        ("schedule", "", "main", "full"),
        ("schedule", "", "qubits", "full"),
        ("pull_request", "qubits", "1404/merge", "qubits"),
        ("push", "", "qubits", "qubits"),
        ("pull_request", "main", "1405/merge", "full"),
        ("push", "", "main", "full"),
        ("workflow_dispatch", "", "qubits", "full"),
    ],
)
def test_validate_migrations_profile_keeps_qubits_pr_fast_and_runs_nightly_full(
    event: str,
    base: str,
    ref: str,
    expected_profile: str,
    tmp_path: Path,
) -> None:
    workflow = _load_workflow("validate-migrations.yml")
    step = next(
        s for s in workflow["jobs"]["database_change_scope"]["steps"] if s.get("id") == "profile"
    )
    output = tmp_path / "profile.out"
    subprocess.run(
        ["bash", "-c", step["run"]],
        check=True,
        env={
            **os.environ,
            "EVENT_NAME": event,
            "BASE_REF": base,
            "REF_NAME": ref,
            "GITHUB_OUTPUT": str(output),
        },
    )
    assert output.read_text(encoding="utf-8").strip() == f"profile={expected_profile}"


def test_validate_migrations_nightly_marks_changed_and_pins_qubits_checkout(tmp_path: Path) -> None:
    workflow = _load_workflow("validate-migrations.yml")
    jobs = workflow["jobs"]

    # Default branch is main; scheduled runs must explicitly check out qubits
    # and propagate the exact resolved SHA to every downstream validation job.
    scope_job = jobs["database_change_scope"]
    assert scope_job["outputs"]["checkout_ref"] == "${{ steps.target.outputs.checkout_ref }}"

    scope_checkout = scope_job["steps"][0]
    assert scope_checkout["uses"].startswith("actions/checkout@")
    assert (
        scope_checkout["with"]["ref"] == "${{ github.event_name == 'schedule' && 'qubits' || '' }}"
    )

    railway_checkout = jobs["railway_release_contract"]["steps"][0]
    assert railway_checkout["uses"].startswith("actions/checkout@")
    assert (
        railway_checkout["with"]["ref"]
        == "${{ github.event_name == 'schedule' && 'qubits' || '' }}"
    )

    for job_id in (
        "repository_policy",
        "validate_local_database",
        "validate_data_api_containment",
        "lint_rpc_signatures",
    ):
        checkout = jobs[job_id]["steps"][0]
        assert checkout["uses"].startswith("actions/checkout@"), job_id
        assert (
            checkout["with"]["ref"] == "${{ needs.database_change_scope.outputs.checkout_ref }}"
        ), job_id

    # Verify the target-pinning script pins HEAD SHA on schedule and stays empty otherwise.
    target_step = next(s for s in scope_job["steps"] if s.get("id") == "target")
    head_sha = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=REPOSITORY, text=True
    ).strip()

    schedule_out = tmp_path / "target-schedule.out"
    subprocess.run(
        ["bash", "-c", target_step["run"]],
        cwd=REPOSITORY,
        check=True,
        env={**os.environ, "EVENT_NAME": "schedule", "GITHUB_OUTPUT": str(schedule_out)},
    )
    assert schedule_out.read_text(encoding="utf-8").strip() == f"checkout_ref={head_sha}"

    pr_out = tmp_path / "target-pr.out"
    subprocess.run(
        ["bash", "-c", target_step["run"]],
        cwd=REPOSITORY,
        check=True,
        env={**os.environ, "EVENT_NAME": "pull_request", "GITHUB_OUTPUT": str(pr_out)},
    )
    assert pr_out.read_text(encoding="utf-8").strip() == "checkout_ref="

    # Verify detect step marks changed=true when BASE_REF is empty (schedule / push / dispatch).
    detect_step = next(s for s in scope_job["steps"] if s.get("id") == "detect")
    detect_out = tmp_path / "detect.out"
    subprocess.run(
        ["bash", "-c", detect_step["run"]],
        cwd=REPOSITORY,
        check=True,
        env={**os.environ, "BASE_REF": "", "GITHUB_OUTPUT": str(detect_out)},
    )
    assert detect_out.read_text(encoding="utf-8").strip() == "changed=true"


def test_validate_migrations_full_profile_runs_fresh_install_and_populated_upgrade() -> None:
    workflow = _load_workflow("validate-migrations.yml")
    local_job = workflow["jobs"]["validate_local_database"]
    assert local_job["if"] == (
        "needs.database_change_scope.outputs.changed == 'true'"
        " && needs.database_change_scope.outputs.profile == 'full'"
    )
    step_names = [step.get("name", "") for step in local_job["steps"]]
    assert "Verify fresh install contract path" in step_names
    assert "Upgrade populated standalone database without PuppyPay" in step_names


# ---------------------------------------------------------------------------
# 10.2: Release PR must promote the exact commit accepted on staging
# ---------------------------------------------------------------------------


def _run_staging_match_gate(
    head_sha: str,
    deployments: list[dict],
    statuses_by_id: dict[int, list[dict]],
) -> dict:
    workflow = _load_workflow("main-release-gate.yml")
    step = next(
        s
        for s in workflow["jobs"]["main-release-gate"]["steps"]
        if s.get("name") == "Require promoted commit to match accepted staging deployment"
    )
    harness = r"""
      const headSha = process.argv[1];
      const deployments = JSON.parse(process.argv[2]);
      const statusesById = JSON.parse(process.argv[3]);
      const result = {failed: [], info: [], queries: []};
      const context = {
        repo: {owner: 'puppyone-ai', repo: 'puppyone-cloud'},
        payload: {
          pull_request: {
            number: 999,
            head: {ref: 'qubits', sha: headSha},
            base: {ref: 'main', sha: 'base-main-sha'},
            labels: [],
          },
        },
      };
      const core = {
        info(msg) { result.info.push(msg); },
        warning(msg) { result.info.push('WARN:' + msg); },
        setFailed(msg) { result.failed.push(msg); },
      };
      const github = {
        rest: {
          repos: {
            listDeployments: 'listDeployments',
            listDeploymentStatuses: 'listDeploymentStatuses',
          },
        },
        async paginate(method, args) {
          result.queries.push({method, args});
          if (method === 'listDeployments') return deployments;
          if (method === 'listDeploymentStatuses') return statusesById[String(args.deployment_id)] || [];
          throw new Error('Unexpected API method: ' + method);
        },
      };
    """
    harness += (
        "(async () => {\n"
        + step["with"]["script"]
        + "\n})().then(() => console.log(JSON.stringify(result)));"
    )
    completed = subprocess.run(
        [
            "node",
            "-e",
            harness,
            head_sha,
            json.dumps(deployments),
            json.dumps({str(k): v for k, v in statuses_by_id.items()}),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(completed.stdout)


def test_main_release_gate_declares_deployments_read_permission() -> None:
    workflow = _load_workflow("main-release-gate.yml")
    assert workflow["permissions"]["deployments"] == "read"


def test_main_release_gate_passes_when_pr_head_matches_latest_accepted_staging() -> None:
    result = _run_staging_match_gate(
        head_sha="sha-staging-accepted",
        deployments=[
            {"id": 102, "sha": "sha-staging-accepted"},
            {"id": 101, "sha": "sha-older-accepted"},
        ],
        statuses_by_id={
            102: [{"state": "success"}, {"state": "in_progress"}],
            101: [{"state": "inactive"}, {"state": "success"}, {"state": "in_progress"}],
        },
    )
    assert result["failed"] == []
    assert any("sha-staging-accepted" in msg for msg in result["info"])
    first_query = result["queries"][0]
    assert first_query["method"] == "listDeployments"
    assert first_query["args"]["environment"] == "staging"
    assert first_query["args"]["task"] == "puppyone-release"


def test_main_release_gate_ignores_unaccepted_newer_deployment_when_checking_latest_accepted() -> (
    None
):
    # Staging deployed sha-old (accepted), then sha-new failed on staging.
    # Promoting sha-new must fail; promoting sha-old still matches what staging accepted.
    deployments = [
        {"id": 202, "sha": "sha-new-failed"},
        {"id": 201, "sha": "sha-old-accepted"},
    ]
    statuses = {
        202: [{"state": "failure"}, {"state": "in_progress"}],
        201: [{"state": "success"}, {"state": "in_progress"}],
    }

    fail_new = _run_staging_match_gate("sha-new-failed", deployments, statuses)
    assert len(fail_new["failed"]) == 1
    assert "sha-new-failed" in fail_new["failed"][0]
    assert "sha-old-accepted" in fail_new["failed"][0]

    pass_old = _run_staging_match_gate("sha-old-accepted", deployments, statuses)
    assert pass_old["failed"] == []


@pytest.mark.parametrize(
    ("head_sha", "deployments", "statuses", "expected_fragment"),
    [
        (
            "sha-stale-or-hotfix",
            [
                {"id": 302, "sha": "sha-staging-newer"},
                {"id": 301, "sha": "sha-stale-or-hotfix"},
            ],
            {
                302: [{"state": "success"}, {"state": "in_progress"}],
                301: [{"state": "inactive"}, {"state": "success"}],
            },
            "sha-staging-newer",
        ),
        (
            "sha-in-progress-only",
            [{"id": 401, "sha": "sha-in-progress-only"}],
            {401: [{"state": "in_progress"}]},
            "No accepted staging deployment",
        ),
        (
            "sha-no-deployments",
            [],
            {},
            "No accepted staging deployment",
        ),
        (
            "sha-mixed-failure",
            [{"id": 501, "sha": "sha-mixed-failure"}],
            {501: [{"state": "failure"}, {"state": "success"}]},
            "No accepted staging deployment",
        ),
    ],
)
def test_main_release_gate_rejects_unaccepted_or_mismatched_staging_commits(
    head_sha: str,
    deployments: list[dict],
    statuses: dict[int, list[dict]],
    expected_fragment: str,
) -> None:
    result = _run_staging_match_gate(head_sha, deployments, statuses)
    assert len(result["failed"]) == 1
    assert expected_fragment in result["failed"][0]


def _init_git_history(repo: Path) -> dict[str, str]:
    """Build a tiny deterministic Git graph covering prod, staging, newer, hotfix, and merge."""

    def git(*args: str) -> str:
        return subprocess.check_output(
            ["git", *args],
            cwd=repo,
            text=True,
            env={
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.invalid",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.invalid",
            },
        ).strip()

    git("init", "-b", "main")
    (repo / "state.txt").write_text("base\n", encoding="utf-8")
    git("add", "state.txt")
    git("commit", "-m", "base")
    prod = git("rev-parse", "HEAD")

    git("checkout", "-b", "qubits")
    (repo / "qubits.txt").write_text("staging\n", encoding="utf-8")
    git("add", "qubits.txt")
    git("commit", "-m", "staging accepted")
    staging = git("rev-parse", "HEAD")

    (repo / "qubits.txt").write_text("newer\n", encoding="utf-8")
    git("add", "qubits.txt")
    git("commit", "-m", "newer unaccepted on staging")
    newer = git("rev-parse", "HEAD")

    git("checkout", "-b", "hotfix/urgent", prod)
    (repo / "hotfix.txt").write_text("hotfix\n", encoding="utf-8")
    git("add", "hotfix.txt")
    git("commit", "-m", "diverged hotfix")
    hotfix = git("rev-parse", "HEAD")

    # Simulate GitHub's PR merge commit: merge(main=prod, qubits=staging)
    git("checkout", "main")
    git("merge", "--no-ff", staging, "-m", "merge qubits into main")
    merge_commit = git("rev-parse", "HEAD")

    return {
        "prod": prod,
        "staging": staging,
        "newer": newer,
        "hotfix": hotfix,
        "merge": merge_commit,
    }


def test_rehearsal_baseline_guard_runs_before_heavy_setup() -> None:
    workflow = _load_workflow("release-upgrade-rehearsal.yml")
    steps = workflow["jobs"]["rehearse"]["steps"]
    names = [step.get("name", "") for step in steps]
    baseline_idx = names.index("Resolve the last accepted target version")
    guard_idx = names.index("Verify upgrade baseline matches promoted revision")
    install_idx = names.index("Install locked rehearsal dependencies")
    rehearse_idx = names.index("Rehearse the complete populated upgrade and acceptance")
    assert baseline_idx < guard_idx < install_idx < rehearse_idx


@pytest.mark.parametrize(
    ("event", "environment", "head_key", "baseline_key", "pr_head_key", "expect_ok"),
    [
        # Normal PR qubits->main where PR head == accepted staging commit
        ("pull_request", "staging", "merge", "staging", "staging", True),
        # Normal PR qubits->main for the production matrix leg (prod is ancestor of merge)
        ("pull_request", "production", "merge", "prod", "staging", True),
        # PR promotes newer commit not yet accepted on staging -> fail fast
        ("pull_request", "staging", "newer", "staging", "newer", False),
        # Diverged hotfix PR into main while staging is ahead -> fail fast
        ("pull_request", "staging", "hotfix", "staging", "hotfix", False),
        # Push to main after merging qubits->main (HEAD is merge commit whose parent is staging)
        ("push", "staging", "merge", "staging", "", True),
        ("push", "production", "merge", "prod", "", True),
        # Push to main of a diverged hotfix lacking staging commit -> fail fast (backwards upgrade)
        ("push", "staging", "hotfix", "staging", "", False),
        # Manual rehearsal of a newer commit ahead of staging -> allowed (forward upgrade)
        ("workflow_dispatch", "staging", "newer", "staging", "", True),
        # Manual rehearsal of an older commit behind staging -> fail fast (backwards upgrade)
        ("workflow_dispatch", "staging", "prod", "staging", "", False),
    ],
)
def test_rehearsal_baseline_guard_blocks_unaccepted_and_backwards_upgrades(
    event: str,
    environment: str,
    head_key: str,
    baseline_key: str,
    pr_head_key: str,
    expect_ok: bool,
    tmp_path: Path,
) -> None:
    commits = _init_git_history(tmp_path)
    subprocess.run(
        ["git", "checkout", commits[head_key]], cwd=tmp_path, check=True, capture_output=True
    )

    workflow = _load_workflow("release-upgrade-rehearsal.yml")
    guard = next(
        s
        for s in workflow["jobs"]["rehearse"]["steps"]
        if s.get("name") == "Verify upgrade baseline matches promoted revision"
    )
    completed = subprocess.run(
        ["bash", "-c", guard["run"]],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "EVENT_NAME": event,
            "BASELINE_ENVIRONMENT": environment,
            "UPGRADE_BASE": commits[baseline_key],
            "PR_HEAD_SHA": commits[pr_head_key] if pr_head_key else "",
        },
    )
    assert (completed.returncode == 0) is expect_ok, completed.stdout + completed.stderr
