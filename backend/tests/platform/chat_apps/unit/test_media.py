"""Pure unit tests for chat-app media helpers: inbound image partitioning & outbound screenshots."""

from __future__ import annotations

import base64

from src.platform.agent.runtime.control.models import MAX_IMAGE_ATTACHMENT_BYTES
from src.platform.chat_apps.media import (
    encode_image_attachment,
    extract_last_screenshot,
    partition_inbound_attachments,
    unsupported_files_notice,
)
from src.platform.chat_apps.ports import DownloadedMedia

PNG_BYTES = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF"


def test_partition_keeps_up_to_four_valid_images_and_tracks_skipped_files():
    raw = [
        {"id": f"F{i}", "name": f"img{i}.png", "mime_type": "image/png", "size": 100, "url": f"https://files.slack.com/{i}"}
        for i in range(6)
    ] + [
        {"id": "F7", "name": "report.pdf", "mime_type": "application/pdf", "size": 2048, "url": "https://files.slack.com/pdf"},
        {"id": "F8", "name": "huge.png", "mime_type": "image/png", "size": MAX_IMAGE_ATTACHMENT_BYTES + 1, "url": "https://files.slack.com/huge"},
        {"id": "F9", "name": "nourl.png", "mime_type": "image/png", "size": 50, "url": None},
    ]
    plan = partition_inbound_attachments(raw)
    assert [img.name for img in plan.images] == ["img0.png", "img1.png", "img2.png", "img3.png"]
    assert plan.ignored_images == 2
    assert plan.unsupported_names == ("report.pdf", "huge.png", "nourl.png")


def test_encode_image_attachment_validates_mime_and_size():
    encoded = encode_image_attachment(DownloadedMedia(name="shot.png", mime_type="IMAGE/PNG", data=PNG_BYTES))
    assert encoded is not None
    assert encoded.kind == "image"
    assert encoded.mime_type == "image/png"
    assert base64.b64decode(encoded.data_base64) == PNG_BYTES

    assert encode_image_attachment(DownloadedMedia(name="x.pdf", mime_type="application/pdf", data=b"%PDF")) is None
    assert encode_image_attachment(DownloadedMedia(name="empty.png", mime_type="image/png", data=b"")) is None
    assert (
        encode_image_attachment(
            DownloadedMedia(name="big.png", mime_type="image/png", data=b"x" * (MAX_IMAGE_ATTACHMENT_BYTES + 1))
        )
        is None
    )


def test_unsupported_files_notice_mentions_files_and_excess_images():
    assert unsupported_files_notice(()) is None
    notice = unsupported_files_notice(["a.pdf", "b.zip"], ignored_images=2)
    assert notice is not None
    assert "a.pdf, b.zip" in notice
    assert "first 4 images" in notice
    assert "2 extra images skipped" in notice

    many = unsupported_files_notice([f"f{i}.pdf" for i in range(7)])
    assert many is not None
    assert "+2 more" in many


def test_extract_last_screenshot_returns_final_valid_image_across_tools():
    first_b64 = base64.b64encode(PNG_BYTES).decode()
    last_b64 = base64.b64encode(JPEG_BYTES).decode()
    run = {
        "tools": [
            {
                "name": "browser_screenshot",
                "result": {
                    "content": [
                        {"type": "text", "text": "captured"},
                        {"type": "image", "mimeType": "image/png", "data": first_b64},
                    ]
                },
            },
            {
                "name": "computer_screenshot",
                "result": {
                    "pi_result": {
                        "content": [
                            {"type": "image", "mimeType": "image/jpeg", "data": f"data:image/jpeg;base64,{last_b64}"},
                            {"type": "image", "mimeType": "image/png", "data": "not-valid-base64!!!"},
                        ]
                    }
                },
            },
            {"name": "bash", "result": {"content": [{"type": "text", "text": "ok"}]}},
        ]
    }
    shot = extract_last_screenshot(run)
    assert shot is not None
    assert shot.mime_type == "image/jpeg"
    assert shot.name == "screenshot.jpg"
    assert shot.data == JPEG_BYTES
    assert extract_last_screenshot({"tools": []}) is None
