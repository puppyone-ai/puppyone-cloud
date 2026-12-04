import base64
from uuid import uuid4

import pytest
from pydantic import ValidationError

from src.platform.agent.runtime.control.models import SubmitRun
from src.platform.agent.service import submission_digest


def test_agent_request_requires_prompt_and_durable_identity():
    with pytest.raises(ValidationError):
        SubmitRun(project_id="project", request_id=uuid4(), prompt="")
    with pytest.raises(ValidationError):
        SubmitRun(project_id="project", prompt="Run this")
    with pytest.raises(ValidationError):
        SubmitRun(
            project_id="project", request_id=uuid4(), prompt="Run this", model="client-selected"
        )


def test_submit_run_accepts_valid_image_attachments_and_enforces_limits():
    png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16).decode()
    req = SubmitRun(
        project_id="project",
        request_id=uuid4(),
        prompt="Inspect this screenshot",
        attachments=[
            {
                "kind": "image",
                "name": "screen.png",
                "mime_type": "image/png",
                "data_base64": png_b64,
            }
        ],
    )
    assert len(req.attachments) == 1
    assert req.attachments[0].mime_type == "image/png"

    # Rejects unsupported MIME type (e.g. svg / pdf / executable).
    with pytest.raises(ValidationError):
        SubmitRun(
            project_id="project",
            request_id=uuid4(),
            prompt="Bad mime",
            attachments=[
                {
                    "kind": "image",
                    "name": "bad.svg",
                    "mime_type": "image/svg+xml",
                    "data_base64": png_b64,
                }
            ],
        )

    # Rejects more than 4 images per turn.
    with pytest.raises(ValidationError):
        SubmitRun(
            project_id="project",
            request_id=uuid4(),
            prompt="Too many",
            attachments=[
                {
                    "kind": "image",
                    "name": f"img-{idx}.png",
                    "mime_type": "image/png",
                    "data_base64": png_b64,
                }
                for idx in range(5)
            ],
        )

    # Rejects invalid base64 payload.
    with pytest.raises(ValidationError):
        SubmitRun(
            project_id="project",
            request_id=uuid4(),
            prompt="Corrupt",
            attachments=[
                {
                    "kind": "image",
                    "name": "bad.png",
                    "mime_type": "image/png",
                    "data_base64": "!!!not-base64!!!",
                }
            ],
        )


def test_submission_digest_is_backward_compatible_without_attachments():
    req_id = uuid4()
    legacy_like = SubmitRun(project_id="project", request_id=req_id, prompt="Hello")
    explicit_empty = SubmitRun(
        project_id="project", request_id=req_id, prompt="Hello", attachments=[]
    )
    assert submission_digest(legacy_like) == submission_digest(explicit_empty)

    png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()
    with_img = SubmitRun(
        project_id="project",
        request_id=req_id,
        prompt="Hello",
        attachments=[
            {
                "kind": "image",
                "name": "a.png",
                "mime_type": "image/png",
                "data_base64": png_b64,
            }
        ],
    )
    assert submission_digest(with_img) != submission_digest(legacy_like)
