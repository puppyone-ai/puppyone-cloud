from unittest.mock import Mock

import pytest

from src.platform.sandbox.providers.aliyun_ecs.client import EcsClient

ID = "i-abcdefgh12345678"


def test_get_reports_absence_and_known_states_only():
    call = Mock(side_effect=[{"Instances": {"Instance": []}}])
    assert EcsClient(call).get(ID) is None
    call = Mock(
        return_value={"Instances": {"Instance": [{"Status": "Running", "AutoReleaseTime": "t"}]}}
    )
    assert EcsClient(call).get(ID) == {"id": ID, "state": "Running", "release_time": "t"}
    call = Mock(return_value={"Instances": {"Instance": [{"Status": "Mystery"}]}})
    with pytest.raises(RuntimeError):
        EcsClient(call).get(ID)


def test_stop_ends_compute_billing_unless_the_caller_keeps_it():
    call = Mock()
    EcsClient(call).stop(ID)
    call.assert_called_with("StopInstance", InstanceId=ID, StoppedMode="StopCharging")
    EcsClient(call).stop(ID, keep_billing=True)
    call.assert_called_with("StopInstance", InstanceId=ID)


def test_delete_is_forced_and_names_are_looked_up_before_any_repurchase():
    call = Mock(return_value={"Instances": {"Instance": [{"InstanceId": ID}]}})
    client = EcsClient(call)
    assert client.find("win-eval-01") == [ID]
    client.delete(ID)
    call.assert_called_with("DeleteInstance", InstanceId=ID, Force="true")


@pytest.mark.parametrize("bad", ["", "i-1", "i-abc; rm -rf", None, 5])
def test_only_well_formed_instance_ids_reach_the_cli(bad):
    call = Mock()
    for action in (EcsClient(call).get, EcsClient(call).start, EcsClient(call).delete):
        with pytest.raises(ValueError):
            action(bad)
    call.assert_not_called()
