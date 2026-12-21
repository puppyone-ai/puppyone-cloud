"""Exercise the actual PR aggregation step, including unplanned skipped jobs."""

import json
import os
import subprocess
from pathlib import Path

import pytest
import yaml

WORKFLOWS = Path(__file__).resolve().parents[6] / ".github" / "workflows"


def check(selected, web, backend="success"):
    jobs = yaml.safe_load((WORKFLOWS / "hosts-and-architecture-tests.yml").read_text())["jobs"]
    gate = jobs["result"]
    assert set(gate["needs"]) == set(jobs) - {"result"}
    results = {name: {"result": "success"} for name in gate["needs"]}
    results["scope"]["outputs"] = {"ade": selected}
    results["ade"]["result"] = web
    results["fast"]["result"] = backend
    return subprocess.run(
        ["bash", "-eu", "-c", gate["steps"][0]["run"]],
        env={**os.environ, "RESULTS": json.dumps(results)},
        capture_output=True,
        text=True,
    )


def test_all_required_suites_pass_or_only_unselected_web_is_skipped():
    assert check("true", "success").returncode == 0
    assert check("false", "skipped").returncode == 0


@pytest.mark.parametrize("state", ["failure", "skipped", "cancelled"])
def test_incomplete_coverage_or_unknown_selection_is_blocking(state):
    assert check("true", state).returncode != 0
    assert check("false", "skipped", state).returncode != 0
    assert check("", state).returncode != 0
