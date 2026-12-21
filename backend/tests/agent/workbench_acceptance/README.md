# Workbench provider acceptance

## Current entry points

Run from `backend/`. These files are intentionally outside normal `test_*.py`
discovery. Live probes provision real resources, can incur charges and require
explicit approval for the target environment. Check cleanup after a failure.
Do not put credentials in receipts.

| Entry point | Scope |
| --- | --- |
| [probe_sprites1_p0.py](probe_sprites1_p0.py) | Live Sprites 1 capabilities using a worker bundle and digest |
| [probe_sprites2_p0.py](probe_sprites2_p0.py) | Live Sprites 2 capabilities using an image pinned by digest |
| [accept_sprites1_layers.py](accept_sprites1_layers.py) | Live layered provisioning, interrupted install, wake and entitlement checks; writes `sprites1-layers-receipt.json` |
| [sprites_local.py](sprites_local.py) | Disposable Linux container only. The management socket is simulated; this is not hosted acceptance. |

See [Sprites worker checks](../../../agent-worker/SPRITES.md) for the opt-in
flags and inputs for each provider generation. The layered check uses the v1
environment and an explicit `uv run pytest -q -s tests/agent/workbench_acceptance/accept_sprites1_layers.py`.
Review any receipt diff before committing. For offline coverage use
[provider unit tests](../../platform/sandbox/unit/) and
[workspace readiness tests](../runtime/test_workspace_readiness.py).

## Historical evidence

These JSON files record particular runs, not guarantees about today's image,
latency or deployment. Keep the related measurements and cleanup records together.

- [Fly runtime](fly-runtime-receipt.json), [Fly I/O](fly-io-receipt.json),
  [persistent connection](persistent-connection-receipt.json) and
  [hosted SSH](hosted-ssh-20261023-receipt.json).
- [Readiness summary](readiness-20261023-receipt.json), [SIN](readiness-20261023-fly-sin.json),
  [LAX](readiness-20261023-fly-lax.json) and [restoration](readiness-20261023-restoration.json).
- [E2B runtime](e2b-runtime-receipt.json), [I/O](e2b-io-receipt.json) and
  [persistent connection](e2b-persistent-connection-receipt.json).
- [Sprites local](sprites-local-receipt.json), [hosted warm](sprites-hosted-warm-receipt.json),
  [restore](sprites-hosted-restore-receipt.json) and [v1 layers](sprites1-layers-receipt.json).

The former Fly, E2B, MCP and production-entry runners were retired in
`fd0ce7b00`. For the original acceptance notes and measurement caveats, see
[the pre-cleanup README](https://github.com/puppyone-ai/puppyone-cloud/blob/751449c6bb794d54fa1c2d36b9c1f65d6517666f/backend/tests/agent/workbench_acceptance/README.md).
Its commands describe older source revisions, not this checkout.
