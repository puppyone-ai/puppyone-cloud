from datetime import UTC, datetime, timedelta
from unittest.mock import Mock
from uuid import uuid4

import pytest

from src.platform.sandbox.providers.aliyun_ecs.trial import provision


@pytest.fixture
def trial():
    return dict(
        switch="test",
        group="test",
        image="win2022_21H2_x64_test.vhd",
        operation=uuid4(),
        release=datetime.now(UTC) + timedelta(hours=1),
    )


@pytest.mark.parametrize("buy", [True, False])
def test_trial_is_bounded_and_requires_explicit_purchase(trial, buy):
    call = Mock(
        side_effect=[
            {"InnerAccessPolicy": "Drop", "Permissions": {"Permission": []}},
            {"TotalCount": 0},
            {"validated": True},
            {"InstanceIdSets": {"InstanceIdSet": ["one"]}},
        ]
    )
    assert provision(**trial, buy=buy, call=call) == ("one" if buy else "validated")
    assert call.call_count == 3 + int(buy)
    args = call.call_args_list[2].kwargs.copy()
    assert args.pop("DryRun") == "true"
    assert args["Amount"] == 1 and args["InstanceChargeType"] == "PostPaid"
    assert args["AutoReleaseTime"].endswith("Z")
    if buy:
        assert args == call.call_args.kwargs


@pytest.mark.parametrize(
    "responses",
    [
        [{"InnerAccessPolicy": "Drop", "Permissions": {"Permission": [{"Direction": "ingress"}]}}],
        [{"InnerAccessPolicy": "Drop", "Permissions": {"Permission": []}}, {"TotalCount": 1}],
        [{"InnerAccessPolicy": "Drop", "Permissions": {"Permission": []}}, {"TotalCount": 0}, RuntimeError("NotEnoughBalance")],
    ],
)
def test_trial_refusal_does_not_purchase(trial, responses):
    call = Mock(side_effect=responses)
    with pytest.raises((ValueError, RuntimeError)):
        provision(**trial, buy=True, call=call)
    assert call.call_count == len(responses)
