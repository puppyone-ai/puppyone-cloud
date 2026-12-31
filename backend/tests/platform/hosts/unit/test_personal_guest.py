import base64
from unittest.mock import Mock
from uuid import uuid4

from src.platform.hosts.enrollment import HostEnrollments, code_hash


def test_guest_receives_only_a_private_device_enrollment():
    repo = Mock()
    enrollments = HostEnrollments(repo)
    owner = str(uuid4())
    guest = uuid4()
    code = enrollments.issue_guest(owner, guest)
    assert code.startswith("lima.") and len(code) == 48
    repo.command.assert_called_once_with(
        "host_guest_issue", p_owner=owner, p_guest=str(guest), p_code_hash=code_hash(code)
    )
    for token, expected in [(code, "host_guest_enroll"), ("A" * 43, "host_device_enroll")]:
        enrollments.enroll(token, base64.b64encode(b"K" * 32).decode(), "Guest", uuid4(), "workspace")
        assert repo.command.call_args.args == (expected,)
        assert repo.command.call_args.kwargs["p_code_hash"] == code_hash(token)
        assert token not in repr(repo.command.call_args)
