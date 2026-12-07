"""Pure media helpers for chat apps: inbound image selection and outbound screenshot extraction."""

from __future__ import annotations

import base64
import binascii
import re
from collections.abc import Sequence
from dataclasses import dataclass

from src.platform.agent.runtime.control.models import (
    ALLOWED_IMAGE_MIMES,
    MAX_ATTACHMENTS_PER_RUN,
    MAX_IMAGE_ATTACHMENT_BYTES,
    ImageAttachment,
)
from src.platform.chat_apps.words import word
from src.platform.chat_apps.ports import AttachmentRef, DownloadedMedia

_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def _clean_name(value: str | None) -> str:
    return _CONTROL.sub(" ", value or "").replace("[", "(").replace("]", ")").strip()[:64]

_MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
}

DEFAULT_IMAGE_PROMPT = "Please look at the attached image(s) and help with what is shown."


@dataclass(frozen=True)
class InboundMediaPlan:
    """How inbound chat attachments map onto a Cloud Agent Run."""

    images: tuple[AttachmentRef, ...] = ()
    ignored_images: int = 0
    unsupported_names: tuple[str, ...] = ()


def partition_inbound_attachments(raw_attachments: Sequence[dict] | None) -> InboundMediaPlan:
    """Split inbound file metadata into supported images (up to 4) and unsupported files."""
    if not raw_attachments:
        return InboundMediaPlan()
    images: list[AttachmentRef] = []
    ignored_images = 0
    unsupported: list[str] = []
    for item in raw_attachments:
        if not isinstance(item, dict):
            continue
        name = _clean_name(str(item.get("name") or "file")) or "file"
        mime = str(item.get("mime_type") or "").strip().lower()
        size = item.get("size")
        url = item.get("url")
        valid_size = size is None or (isinstance(size, int) and 0 < size <= MAX_IMAGE_ATTACHMENT_BYTES)
        if mime in ALLOWED_IMAGE_MIMES and valid_size and isinstance(url, str) and url.strip():
            if len(images) < MAX_ATTACHMENTS_PER_RUN:
                images.append(
                    AttachmentRef(
                        id=str(item.get("id") or ""),
                        name=name,
                        mime_type=mime,
                        size=size if isinstance(size, int) else None,
                        url=url.strip(),
                    )
                )
            else:
                ignored_images += 1
        else:
            unsupported.append(name)
    return InboundMediaPlan(
        images=tuple(images),
        ignored_images=ignored_images,
        unsupported_names=tuple(unsupported),
    )


def encode_image_attachment(downloaded: DownloadedMedia) -> ImageAttachment | None:
    """Convert downloaded image bytes into a validated ``ImageAttachment`` for ``SubmitRun``."""
    mime = downloaded.mime_type.strip().lower()
    if mime not in ALLOWED_IMAGE_MIMES:
        return None
    if not downloaded.data or len(downloaded.data) > MAX_IMAGE_ATTACHMENT_BYTES:
        return None
    name = _clean_name(downloaded.name) or f"image.{_MIME_EXT[mime]}"
    encoded = base64.b64encode(downloaded.data).decode("ascii")
    return ImageAttachment(kind="image", name=name, mime_type=mime, data_base64=encoded)


def unsupported_files_notice(
    unsupported_names: Sequence[str], *, ignored_images: int = 0, locale: str = "en"
) -> str | None:
    """Explain skipped non-image / oversized / excess attachments instead of dropping silently."""
    parts: list[str] = []
    if unsupported_names:
        shown = ", ".join(_clean_name(n) or "file" for n in unsupported_names[:5])
        if len(unsupported_names) > 5:
            shown += word("more", locale, count=len(unsupported_names) - 5)
        parts.append(word("skipped", locale, names=shown))
    if ignored_images > 0:
        parts.append(
            word(
                "extra_images",
                locale,
                limit=MAX_ATTACHMENTS_PER_RUN,
                count=ignored_images,
                s="s" if ignored_images != 1 else "",
            )
        )
    return ("" if locale == "zh" else " ").join(parts) if parts else None


def _decode_image_block(block: dict) -> DownloadedMedia | None:
    if not isinstance(block, dict) or block.get("type") != "image":
        return None
    raw_b64 = block.get("data")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        return None
    text = raw_b64.strip()
    inferred_mime = None
    if text.startswith("data:") and ";base64," in text:
        header, text = text.split(";base64,", 1)
        inferred_mime = header[5:].strip().lower()
    mime = str(block.get("mimeType") or block.get("mime_type") or inferred_mime or "").strip().lower()
    if mime not in ALLOWED_IMAGE_MIMES:
        return None
    compact = "".join(text.split())
    try:
        data = base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError):
        return None
    if not data or len(data) > MAX_IMAGE_ATTACHMENT_BYTES:
        return None
    ext = _MIME_EXT[mime]
    return DownloadedMedia(name=f"screenshot.{ext}", mime_type=mime, data=data)


def extract_last_screenshot(run: dict) -> DownloadedMedia | None:
    """Return the last valid image block emitted by any tool in a completed Run snapshot."""
    tools = run.get("tools") or []
    for tool in reversed(tools):
        if not isinstance(tool, dict):
            continue
        result = tool.get("result")
        if not isinstance(result, dict):
            continue
        if isinstance(result.get("pi_result"), dict):
            result = result["pi_result"]
        content = result.get("content")
        if not isinstance(content, list):
            continue
        for block in reversed(content):
            media = _decode_image_block(block)
            if media is not None:
                return media
    return None
