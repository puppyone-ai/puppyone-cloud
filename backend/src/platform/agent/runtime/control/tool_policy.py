"""Automatic sandbox work with confirmation for recognizable destructive actions.

This is a UX guard, not a shell security boundary: arbitrary programs can have
effects that cannot be inferred from their command text. OS isolation, grants,
read-only enforcement and fenced Git publication remain authoritative.
"""

import posixpath
import shlex
from datetime import UTC, datetime

from src.platform.sandbox.platforms import LINUX, GuestPlatform

# An unanswered Run must not hold its machine awake forever.
APPROVAL_WAIT_SECONDS = 1800

_WINDOWS_DELETE_COMMANDS = frozenset({"remove-item", "ri", "del", "erase", "rd", "rmdir"})


def approval_expired(receipt: dict) -> bool:
    """A waiting receipt's own timestamp, so a re-dispatched Run keeps the same deadline."""
    waiting_since = datetime.fromisoformat(receipt["updated_at"])
    return (datetime.now(UTC) - waiting_since).total_seconds() >= APPROVAL_WAIT_SECONDS


def _normalize_guest_path(raw: str, platform: GuestPlatform) -> str:
    if platform.path_separator == "\\":
        return posixpath.normpath(raw.replace("\\", "/"))
    return posixpath.normpath(raw)


def _strip_repo_root(path: str, platform: GuestPlatform) -> str:
    repo = _normalize_guest_path(platform.repo_root, platform).rstrip("/")
    prefix = f"{repo}/"
    if platform.path_separator == "\\":
        if path.lower().startswith(prefix.lower()):
            return path[len(prefix) :]
        return path
    if path.startswith(prefix):
        return path[len(prefix) :]
    return path


def _workspace_roots(platform: GuestPlatform) -> set[str]:
    repo = _normalize_guest_path(platform.repo_root, platform).rstrip("/")
    parent = posixpath.dirname(repo)
    roots = {".", "..", "/", "~", "$PWD", repo}
    if parent:
        roots.add(parent)
    if platform.path_separator == "\\":
        # Include drive root (e.g. "c:/", "c:") and lowercase variants for case-insensitive matching.
        drive = repo.split("/", 1)[0] if ":" in repo.split("/", 1)[0] else ""
        extra = {item.lower() for item in roots}
        if drive:
            extra.update({drive.lower(), f"{drive.lower()}/"})
        roots |= extra
    return roots


def approval_reason(
    name: str,
    value: dict,
    *,
    platform: GuestPlatform | None = None,
) -> str | None:
    active = platform or LINUX
    if name in {"write", "edit"}:
        path = _strip_repo_root(_normalize_guest_path(str(value.get("path", "")), active), active)
        normalized_check = path.lower() if active.path_separator == "\\" else path
        if normalized_check == ".git" or normalized_check.startswith(".git/"):
            return "Change Git repository metadata"
    if name == "bash":
        return _shell_reason(str(value.get("command", "")), platform=active)
    return None


def _shell_reason(
    command: str,
    depth: int = 0,
    *,
    platform: GuestPlatform = LINUX,
) -> str | None:
    if depth > 8:
        return "Review deeply nested shell execution"
    lexer = shlex.shlex(
        command,
        posix=platform.path_separator != "\\",
        punctuation_chars=";&|()\n",
    )
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    try:
        tokens = list(lexer)
    except ValueError:
        # Invalid syntax is a normal tool error, not a reason to wait for a human.
        return None
    if platform.path_separator == "\\":
        tokens = [_unquote_windows_token(token) for token in tokens]
    words: list[str] = []
    for token in [*tokens, ";"]:
        if token and all(char in ";&|()\n" for char in token):
            reason = _command_reason(words, depth, platform=platform)
            if reason:
                return reason
            words = []
        else:
            words.append(token)
    return None


def _unquote_windows_token(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in {'"', "'"}:
        return token[1:-1]
    return token


def _command_reason(
    words: list[str],
    depth: int,
    *,
    platform: GuestPlatform = LINUX,
) -> str | None:
    # Common shell prefixes. Do not search argument strings: e.g. printing a
    # document that mentions `git reset --hard` must execute without a prompt.
    while words and (
        words[0] in {"if", "then", "elif", "else", "do", "!", "command", "exec", "env"}
        or ("=" in words[0] and words[0].split("=", 1)[0].isidentifier())
    ):
        words = words[1:]
    if not words:
        return None
    executable, *args = words
    is_windows = platform.path_separator == "\\"
    executable = posixpath.basename(executable.replace("\\", "/") if is_windows else executable)
    exec_cmp = executable.lower() if is_windows else executable
    if is_windows and exec_cmp.endswith(".exe"):
        exec_cmp = exec_cmp[:-4]
    if exec_cmp in {"bash", "sh", "zsh", "dash"}:
        for index, arg in enumerate(args[:-1]):
            if arg.startswith("-") and not arg.startswith("--") and "c" in arg:
                return _shell_reason(args[index + 1], depth + 1, platform=platform)
    if is_windows and exec_cmp in {"powershell", "pwsh"}:
        for index, arg in enumerate(args[:-1]):
            if arg.lower() in {"-c", "-command"}:
                return _shell_reason(" ".join(args[index + 1 :]), depth + 1, platform=platform)
    if is_windows and exec_cmp == "cmd":
        for index, arg in enumerate(args[:-1]):
            if arg.lower() == "/c":
                return _shell_reason(" ".join(args[index + 1 :]), depth + 1, platform=platform)
    if exec_cmp == "eval":
        return _shell_reason(" ".join(args), depth + 1, platform=platform)
    if exec_cmp == "git":
        while args and args[0].startswith("-"):
            option = args.pop(0)
            if option in {"-C", "-c", "--git-dir", "--work-tree", "--namespace"} and args:
                args.pop(0)
        return _git_reason(args)
    if exec_cmp == "rm" or (is_windows and exec_cmp in _WINDOWS_DELETE_COMMANDS):
        recursive = any(
            _flag(arg, "rR", "--recursive")
            or (is_windows and arg.lower() in {"-recurse", "/s", "-r"})
            for arg in args
        )
        targets = [
            _normalize_guest_path(arg, platform)
            for arg in args
            if not arg.startswith("-") and not (is_windows and arg.startswith("/"))
        ]
        if any(
            ".git" in (target.lower() if is_windows else target).split("/") for target in targets
        ):
            return "Delete Git repository metadata"
        roots = _workspace_roots(platform)
        if any(
            target.endswith("*")
            or (recursive and ((target.lower() if is_windows else target) in roots))
            for target in targets
        ):
            return "Recursively delete a workspace or many files"
    if exec_cmp == "find" and "-delete" in args:
        return "Delete files across a directory tree"
    return None


def _flag(value: str, short: str, *long: str) -> bool:
    return value in long or (
        value.startswith("-")
        and not value.startswith("--")
        and any(flag in value[1:] for flag in short)
    )


def _git_reason(args: list[str]) -> str | None:
    if not args:
        return None
    verb, *options = args
    if verb == "reset" and "--hard" in options:
        return "Discard uncommitted changes"
    if (
        verb == "clean"
        and not any(_flag(arg, "n", "--dry-run") for arg in options)
        and any(_flag(arg, "f", "--force") for arg in options)
    ):
        return "Delete untracked files"
    if verb == "switch" and any(
        _flag(arg, "fC", "--force", "--discard-changes", "--force-create") for arg in options
    ):
        return "Discard working changes or overwrite a branch"
    if verb in {"checkout", "restore"}:
        if "--" in options or any(_flag(arg, "fW", "--force", "--worktree") for arg in options):
            return "Discard working tree changes"
        if verb == "restore" and not any(_flag(arg, "S", "--staged") for arg in options):
            return "Discard working tree changes"
    if verb == "push" and any(_flag(arg, "n", "--dry-run") for arg in options):
        return None
    if verb == "push" and any(
        _flag(
            arg,
            "fd",
            "--force",
            "--force-with-lease",
            "--force-if-includes",
            "--mirror",
            "--delete",
        )
        or arg.startswith(("+", "--force-with-lease="))
        or (arg.startswith(":") and len(arg) > 1)
        for arg in options
    ):
        return "Rewrite or delete remote Git history"
    if verb == "branch" and any(_flag(arg, "dDf", "--delete", "--force") for arg in options):
        return "Delete or overwrite a Git branch"
    if verb in {"filter-branch", "filter-repo", "prune"} or (
        verb == "reflog" and options and options[0] in {"expire", "delete", "drop"}
    ):
        return "Rewrite or remove Git history"
    return None
