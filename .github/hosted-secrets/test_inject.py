"""Offline release checks. Only the SDK network boundary is replaced."""

import io
import os
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from onepassword.client import Client
from onepassword.secrets import Secrets
from onepassword.types import ResolveAllResponse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inject

VAULT = "a" * 26
ITEM = "b" * 26
REF = f"op://{VAULT}/{ITEM}/credential"
ALT = f"op://{VAULT}/{'c' * 26}/credential"
KEY = "OPENROUTER_API_KEY"
ALIAS = "MANAGED_AI_OPENROUTER_KEY"
CANARY = "synthetic-only-value"
BASE = {inject.KEYS: KEY, inject.TOKEN: "placeholder-only", KEY: REF}


def success(value=CANARY, item=ITEM, vault=VAULT):
    return {"content": {"secret": value, "itemId": item, "vaultId": vault}}


def response(items):
    return ResolveAllResponse.model_validate({"individualResponses": items})


class Startup(unittest.TestCase):
    def launch(self, env, items=None):
        resolve = AsyncMock(return_value=response(items or {}))
        client = SimpleNamespace(secrets=SimpleNamespace(resolve_all=resolve))
        before = dict(os.environ)
        with (
            patch.dict(os.environ, env, clear=True),
            patch.object(Client, "authenticate", return_value=client) as auth,
            patch.object(os, "execv", return_value=0) as execute,
            patch.object(sys, "stderr", io.StringIO()),
        ):
            status = inject.main()
            child = dict(os.environ)
        self.assertEqual(before, dict(os.environ))
        return status, child, auth, resolve, execute

    def test_legacy_deployment_does_not_contact_provider(self):
        env = {KEY: CANARY, "SERVICE_ROLE": "agent_worker"}
        _, child, auth, _, execute = self.launch(env)
        self.assertEqual(env, child)
        auth.assert_not_called()
        self.assertEqual(execute.call_args.args[0], inject.DISPATCH)

    def test_batch_aliases_and_exec_without_bootstrap_token(self):
        Secrets.validate_secret_reference(REF)
        env = {
            **BASE,
            ALIAS: REF,
            "ANTHROPIC_API_KEY": ALT,
            "PORT": "3000",
            inject.KEYS: f"{KEY}, {ALIAS}, ANTHROPIC_API_KEY",
            "SERVICE_ROLE": "api",
        }
        _, child, auth, resolve, execute = self.launch(
            env, {REF: success(), ALT: success("other", "c" * 26)}
        )
        auth.assert_awaited_once()
        resolve.assert_awaited_once_with([REF, ALT])
        self.assertEqual(
            child,
            {
                KEY: CANARY,
                ALIAS: CANARY,
                "ANTHROPIC_API_KEY": "other",
                "PORT": "3000",
                "SERVICE_ROLE": "api",
            },
        )
        execute.assert_called_once()
        self.assertNotIn(CANARY, repr(execute.call_args))

    def test_partial_or_unsafe_config_stops_before_authentication(self):
        cases = [
            {inject.TOKEN: "example"},
            {KEY: REF},
            {inject.KEYS: KEY, KEY: REF},
            {**BASE, inject.TOKEN: ""},
            {**BASE, KEY: CANARY},
            {**BASE, KEY: REF + "?attribute=otp"},
            {**BASE, KEY: REF + "\n"},
            {**BASE, KEY: "op://vault/item/credential"},
            {**BASE, ALIAS: REF},
            {**BASE, ALIAS: CANARY},
            {**BASE, inject.KEYS: f"{KEY},{ALIAS}", ALIAS: ALT},
            {**BASE, "SERVICE_ROLE": "agent_worker"},
            {**BASE, "SERVICE_ROLE": "unrecognized"},
            {**BASE, inject.KEYS: f"{KEY},{KEY}"},
            {**BASE, inject.KEYS: f"{KEY},{ALIAS}"},
            {**BASE, inject.KEYS: f"{KEY},{ALIAS}", ALIAS: REF.replace(VAULT, "d" * 26)},
        ]
        for forbidden in (
            "PATH",
            "LD_PRELOAD",
            "SERVICE_ROLE",
            "SUPABASE_URL",
            "RAILWAY_TOKEN",
            "PYTHONPATH",
            "OP_CONNECT_HOST",
        ):
            cases.append({inject.KEYS: forbidden, inject.TOKEN: "example", forbidden: REF})
        for env in cases:
            with self.subTest(fields=list(env)):
                code, _, auth, _, execute = self.launch(env)
                self.assertEqual(code, 78)
                auth.assert_not_called()
                execute.assert_not_called()

    def test_bad_provider_response_never_dispatches_partial_results(self):
        env = {**BASE, "ANTHROPIC_API_KEY": ALT, inject.KEYS: f"{KEY},ANTHROPIC_API_KEY"}
        for entry in (
            None,
            {},
            success("wrong item"),
            success("wrong vault", "c" * 26, "z" * 26),
            success("", "c" * 26),
            success(" \n", "c" * 26),
            success(REF, "c" * 26),
            success("bad\x00value", "c" * 26),
        ):
            items = {REF: success()}
            if entry is not None:
                items[ALT] = entry
            code, child, _, _, execute = self.launch(env, items)
            self.assertEqual(code, 75)
            self.assertEqual(child[KEY], REF)
            execute.assert_not_called()

    def child_process(self, code):
        return subprocess.run(
            [sys.executable, "-I", "-B", "-c", code, str(Path(inject.__file__).parent)],
            env=BASE,
            capture_output=True,
            timeout=10,
            check=False,
        )

    def test_exec_preserves_pid_and_passes_only_the_resolved_value(self):
        # Replace the dispatcher with an environment probe in the same PID.
        code = """
import os, sys
sys.path.insert(0, sys.argv[1])
import inject
async def fake(token, refs):
    return {"OPENROUTER_API_KEY": "synthetic-only-value"}
inject.resolve = fake
inject.DISPATCH = sys.executable
probe = '''
import os, sys
assert str(os.getpid()) == sys.argv[1]
assert "OP_SERVICE_ACCOUNT_TOKEN" not in os.environ
assert "PUPPYONE_SECRET_KEYS" not in os.environ
assert os.environ["OPENROUTER_API_KEY"] == "synthetic-only-value"
'''
sys.argv[1:] = ["-I", "-B", "-c", probe, str(os.getpid())]
sys.exit(inject.main())
"""
        result = self.child_process(code)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_native_errors_and_exception_messages_are_redacted(self):
        # Run the failure in a child so this checks real file descriptors too.
        code = """
import asyncio, os, sys
sys.path.insert(0, sys.argv[1])
import inject
async def broken(*args):
    os.write(1, b"synthetic-only-value")
    os.write(2, b"synthetic-only-value")
    print("synthetic-only-value", end="")
    raise ValueError("synthetic-only-value")
inject.resolve = broken
sys.exit(inject.main())
"""
        for error in ("ValueError", "TimeoutError"):
            result = self.child_process(code.replace("ValueError", error))
            self.assertEqual(result.returncode, 75)
            self.assertEqual(result.stdout, b"")
            self.assertEqual(result.stderr, b"Hosted secret retrieval failed. Startup cancelled.\n")


if __name__ == "__main__":
    unittest.main()
