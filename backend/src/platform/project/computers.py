"""Port through which the project list learns which operating system each computer runs.

The workspace layer owns that fact, and Project never imports it: the composition
root installs the reader, as for ``entry_points``.
"""

import logging
from collections.abc import Callable

logger = logging.getLogger(__name__)
_reader: Callable[[list[str]], dict[str, str]] | None = None


def register_computer_platforms(reader: Callable[[list[str]], dict[str, str]]) -> None:
    global _reader
    _reader = reader


def computer_platforms(project_ids: list[str]) -> dict[str, str]:
    """Only the computers that do not run Linux. An icon never fails the list."""
    if not project_ids or _reader is None:
        return {}
    try:
        return _reader(project_ids)
    except Exception:
        logger.warning("computer_platforms_unavailable", exc_info=True)
        return {}
