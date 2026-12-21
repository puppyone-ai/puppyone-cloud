"""Provider associations for the signed-in computer inventory."""


def test_cloud_host_links_are_batched_and_scoped_to_the_inventory_owner():
    from unittest.mock import MagicMock

    from src.platform.workspace.repository import WorkbenchRepository

    client = MagicMock()
    repo = WorkbenchRepository(client)
    assert repo.linked_host_devices("user", []) == set()
    client.table.assert_not_called()
    query = client.table.return_value.select.return_value.eq.return_value.in_.return_value
    query.execute.return_value.data = [{"host_device_id": "vm"}]
    assert repo.linked_host_devices("user", ["mac", "vm"]) == {"vm"}
    client.table.assert_called_once_with("cloud_workbenches")
    client.table.return_value.select.assert_called_once_with("host_device_id")
    client.table.return_value.select.return_value.eq.assert_called_once_with("user_id", "user")
    client.table.return_value.select.return_value.eq.return_value.in_.assert_called_once_with(
        "host_device_id", ["mac", "vm"]
    )
