"""Resolve explicit, service-local references before exec'ing the hosted dispatcher."""

import asyncio
import os
import re
import signal
import sys

DISPATCH = "/app/scripts/dispatch-service.sh"
KEYS = "PUPPYONE_SECRET_KEYS"
TOKEN = "OP_SERVICE_ACCOUNT_TOKEN"
# The hosted adapter accepts stable IDs only. No environment substitution,
# field queries, attachments, shell syntax, or implicit lookup by item title.
REFERENCE = re.compile(r"op://([a-z2-7]{26})/([a-z2-7]{26})/([a-zA-Z0-9_-]{1,64})")
# Only add consumers after reviewing their role and their vault permissions.
# Never map commands, provider endpoints, build or release controls.
OPENROUTER = {"OPENROUTER_API_KEY", "MANAGED_AI_OPENROUTER_KEY"}
ALLOWED_BY_ROLE = {
    "api": OPENROUTER | {"ANTHROPIC_API_KEY"},
}


class ConfigurationError(Exception):
    pass


def references(env):
    found = {key for key, value in env.items() if value.lstrip().lower().startswith("op://")}
    if not found and KEYS not in env and TOKEN not in env:
        return {}
    keys = [name.strip() for name in env.get(KEYS, "").split(",")]
    token = env.get(TOKEN, "")
    if (
        not token.strip()
        or token != token.strip()
        or len(keys) != len(set(keys))
        or not set(keys) <= ALLOWED_BY_ROLE.get(env.get("SERVICE_ROLE") or "api", set())
        or set(keys) != found
    ):
        raise ConfigurationError
    refs = {name: env[name] for name in keys}
    # The API also accepts a legacy fallback name. Don't leave a plaintext
    # shadow credential behind or let a different credential take precedence.
    if found & OPENROUTER:
        aliases = {env[name] for name in OPENROUTER if env.get(name)}
        if len(aliases) != 1:
            raise ConfigurationError
    vaults = set()
    for ref in refs.values():
        match = REFERENCE.fullmatch(ref)
        if not match:
            raise ConfigurationError
        vaults.add(match[1])
    if len(vaults) != 1:
        raise ConfigurationError
    return refs


async def resolve(token, refs):
    from onepassword.client import Client

    client = await Client.authenticate(
        auth=token, integration_name="Puppyone hosted startup", integration_version="1.0.0"
    )
    result = await client.secrets.resolve_all(list(dict.fromkeys(refs.values())))
    values = {}
    for name, ref in refs.items():
        response = result.individual_responses[ref]
        field = response.content
        if response.error is not None or field is None:
            raise RuntimeError
        _, _, vault, item, _ = ref.split("/")
        if (field.vault_id, field.item_id) != (vault, item):
            raise RuntimeError
        value = field.secret
        if not value.strip() or "\0" in value or value.lstrip().lower().startswith("op://"):
            raise RuntimeError
        values[name] = value
    return values


def main():
    try:
        refs = references(os.environ)
    except ConfigurationError:
        print("Hosted secret configuration is incomplete or invalid.", file=sys.stderr)
        return 78

    if refs:
        token = os.environ.pop(TOKEN)
        del os.environ[KEYS]
        # A native SDK call may outlive an asyncio cancellation. Enforce a
        # wall-clock deadline, and keep provider/native diagnostics out of logs.
        signal.signal(signal.SIGALRM, lambda *_: os._exit(75))
        signal.alarm(30)
        saved = (os.dup(1), os.dup(2))
        try:
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), 1)
                os.dup2(sink.fileno(), 2)
            try:
                values = asyncio.run(asyncio.wait_for(resolve(token, refs), timeout=20))
            finally:
                sys.stdout.flush()
                sys.stderr.flush()
        except Exception:
            values = None
        finally:
            signal.alarm(0)
            for fd, copy in enumerate(saved, start=1):
                os.dup2(copy, fd)
                os.close(copy)
        if values is None:
            print("Hosted secret retrieval failed. Startup cancelled.", file=sys.stderr)
            return 75
        os.environ.update(values)

    # Replace this process, preserving signal delivery to Uvicorn and workers.
    os.execv(DISPATCH, [DISPATCH, *sys.argv[1:]])


if __name__ == "__main__":
    sys.exit(main())
