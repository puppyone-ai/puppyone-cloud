import base64

import pytest
from pydantic import ValidationError

from src.platform.managed_ai.schemas import CompletionRequest


def test_completion_request_accepts_data_uri_image_url_parts():
    png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()
    req = CompletionRequest(
        model="claude-sonnet-4",
        messages=[
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "What is shown here?"},
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{png_b64}"},
                    },
                ],
            }
        ],
    )
    assert len(req.messages[0].content) == 2
    assert req.messages[0].content[1].type == "image_url"


def test_completion_request_rejects_remote_http_image_urls_and_unsupported_mimes():
    with pytest.raises(ValidationError):
        CompletionRequest(
            model="claude-sonnet-4",
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://evil.example/ssrf.png"},
                        }
                    ],
                }
            ],
        )

    with pytest.raises(ValidationError):
        CompletionRequest(
            model="claude-sonnet-4",
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/svg+xml;base64,PHN2Zz4="},
                        }
                    ],
                }
            ],
        )
