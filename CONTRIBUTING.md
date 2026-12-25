# Contributing

Thanks for considering contributing to PuppyOne!

## Developer Setup

- Fork and clone the repo
- Copy `.env.example` to `.env` in `backend/` and fill in your credentials
- See [Self-host setup](README.md#self-host) and [`puppy-docs`](https://github.com/puppyone-ai/puppy-docs/tree/main/puppyone/architecture-new/cloud) for full setup and architecture documentation

## Code Style

- **Frontend**: TypeScript/React — follow existing formatting; run `npm run lint` in [PuppyOne Web](https://github.com/puppyone-ai/puppyone/tree/main/web)
- **Backend**: Python 3.12+, use `ruff` formatting (configured in `pyproject.toml`); run `uv run ruff format`

## Configuration Files

- **Single source of truth**: Use `pyproject.toml` for all Python tool configurations (pytest, ruff, mypy, etc.)
- **Do NOT create** `pytest.ini`, `setup.cfg`, or other tool-specific config files
- **Rationale**: Prevents configuration drift (PEP 518 standard)

## Branches and Environments

The branch model and release flow are defined in [`DEVELOPMENT.md`](DEVELOPMENT.md)
and override this file where they conflict. In short: `refactor/<name>` →
`qubits` → `main`. `newmu` has been unused since 2026-07 and `hotfix/*` is
retired: urgent fixes also go through `qubits` → `main`.

| Branch   | Environment | Who pushes here          | How code arrives                         |
|----------|-------------|--------------------------|------------------------------------------|
| `main`   | production  | nobody directly          | merge from `qubits` only                 |
| `qubits` | staging     | nobody directly          | short task branches, `refactor/*` branches, external forks |
| `refactor/<name>` | none | the team doing that refactor | branched from `qubits`; merges `qubits` in daily |

`main` and `qubits` are protected: no direct pushes (not even by admins). Every
change reaches them through a Pull Request that satisfies branch protection
rules (PR + required reviews + required status checks).

## Branch Naming

The full table, including what each branch may merge into, is in
[`DEVELOPMENT.md`](DEVELOPMENT.md). Use lowercase words joined by hyphens.

- `fix/<short-slug>`: bug fixes, including urgent ones
- `feat/<short-slug>`: small features (one or two days of work)
- `chore/<short-slug>`: docs, CI, dependencies, cleanup
- `refactor/<name>`: one big change, merged into `qubits` once when finished
- `try/<name>`: experiments; never merged
- `db/expand-<short-slug>`, `db/data-<short-slug>`,
  `db/cutover-<short-slug>`, or `db/contract-<short-slug>`: database phases,
  handled like `fix/` and `feat/`
- `revert-…`: created by GitHub's Revert button

Retired: `hotfix/`, `release/`, `temp/`, `feature/` (use `feat/`), and
`perf/` / `docs/` (use `fix/` or `chore/`).

## Pull Request Flow

### External contributors (from a fork)

1. Fork the repo on GitHub.
2. Create a feature branch **from `qubits`** (not `main`):
   ```bash
   git remote add upstream https://github.com/puppyone-ai/puppyone-cloud.git
   git fetch upstream
   git checkout -b feat/my-change upstream/qubits
   ```
3. Commit, push to your fork, then open a Pull Request:
   - **Base repository**: `puppyone-ai/puppyone-cloud`
   - **Base branch**: `qubits` (not `main` — `main` only accepts release PRs from `qubits`)
   - **Compare**: `your-fork:feat/my-change`
4. CI does not run automatically on first-time external PRs. A maintainer will
   click "Approve and run workflows" after a quick safety review.
5. After review and CI passes, a maintainer merges into `qubits`. The change
   reaches production when the next `qubits` → `main` release PR is merged.

### Internal contributors (core team)

See [`DEVELOPMENT.md`](DEVELOPMENT.md) for the full flow and diagram.

1. **Fixes, small features and urgent fixes**: branch from `qubits`, open a PR
   into `qubits` and merge within a day or two.
2. **Big refactors**: one `refactor/<name>` branch per refactor, branched from
   `qubits`. Merge `qubits` into it daily. When it is finished and tested,
   merge it into `qubits` right after a release; revert that merge if `qubits`
   breaks.
3. **Release to production (including urgent fixes)**: open PR `qubits` →
   `main`. After the release, merge `main` back into `qubits` if the merge left
   a merge commit on `main`.

`main` PRs are guarded by **Main Release Gate**:

- `qubits` → `main` is the only release path.
- The gate still admits same-repo `hotfix/*` → `main`; under `DEVELOPMENT.md`
  that path is retired and the gate is due to be narrowed.
- all other sources targeting `main` are blocked.
- if the PR author is not `realGuantum`, `realGuantum` must approve the PR.

## CI Checks

| Check                | Trigger                                  | Release policy / role               |
|----------------------|------------------------------------------|-------------------------------------|
| **Frontend Build / Backend tests / application contracts** | PRs to `main`, `main` pushes, manual dispatch | Local/manual for Qubits; production CI retained |
| **Run Gitleaks** | All PRs, protected pushes, weekly schedule | Required on `main`, `qubits` |
| **Main Release Gate** | PRs targeting `main` | Production source + owner gate |
| **Database validation result** | All PRs and protected pushes | Required on `main`, `qubits`; Qubits uses database policy/regression checks, full rehearsals run on main/manual |
| **Release upgrade rehearsal / Installation validation result** | PRs to `main`, `main` pushes, manual dispatch | Local/manual for Qubits; production CI retained |
| **Deploy Database to Qubits** | Every push to `qubits` | Exact-SHA Supabase migration and verification after database checks and Gitleaks |
| **E2E Visual Tests** | Manual (`workflow_dispatch`) | Release/debug acceptance |
| **Supabase Preview** | All PRs | Advisory, not blocking |

Qubits requires `Database validation result` and `Run Gitleaks`; full application
and installation tests run locally before submission, with commands and results
recorded in the PR. Production retains full automatic CI. See
[the release contract](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/operations.md)
for local commands and the distinction between database-ready and application
acceptance. Workflow YAML and GitHub branch protection must be updated together;
a green database-only check does not assert that application tests ran.

Branch housekeeping may delete merged remote branches idle >14 days. Protected
branches (`main`, `qubits`, `newmu`) are never deleted.

## Testing

Put a test next to the one part it covers. A test that needs several parts
running together goes in the root `e2e/` directory.

| Scope | Location |
|-------|----------|
| Backend only | `backend/tests/` |
| Frontend only | `puppyone/web/tests/` |
| Database only | `supabase/tests/` |
| Several parts running together | `e2e/`, see [its README](e2e/README.md) |

Backend test layers:

| Layer | Description |
|-------|-------------|
| `unit` | Pure functions/classes, no external deps |
| `integration` | In-process integration (Supabase/Redis) |
| `contract` | FastAPI route contract tests |
| `e2e` | May call real external services |

Local commands (from `backend/`):

```bash
uv run pytest -v -m "unit"
uv run pytest -v -m "integration"
uv run pytest -v -m "not e2e"
```

## Commit & PR Guidelines

- Use concise commit messages with conventional prefixes: `feat`, `fix`, `chore`, `perf`, `docs`
- **Default PR target is `qubits`** (staging). Only release PRs (`qubits` → `main`) target `main`; urgent fixes also go through `qubits`.
- Include a clear description and test plan in PRs (the PR template will prompt you).
- Link related issues with `Fixes #123` or `Refs #123`.
- Do not include unrelated changes in the same PR — keep PRs focused so review and rollback stay easy.

### Database changes

Read [Database Release & Operations](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/operations.md)
before changing a shared database.

- `supabase/migrations` contains official Supabase schema history and bounded,
  transactional SQL only.
- Complex/long/Python/secret-dependent backfills use immutable
  `supabase/data_migrations/<id>` artifacts.
- A PR may contain a complete ordered Expand/Data/Contract release. Each phase
  has explicit prerequisites in the shared upgrade plan.
- Refresh the target before merge and review all inherited changes, not just
  the last feature commit. Fill in the PR template's history/dependency and
  populated-upgrade evidence; do not add unrelated historical data audits.
- Prefer new draft migrations after the current target history. Already-shared
  older migrations require an explicit catch-up plan and matching upgrade
  fixture; `--include-all` alone is not proof of safe ordering.
- Keep unready cleanup in `contract.pending.sql`. Before merge, prove the full
  populated upgrade locally for Qubits, or in CI for production. After merge, the coordinator establishes the
  real cutover prerequisites before Contract execution and app deployment;
  production does not need to have applied the candidate before merge.
- Never edit a shared/applied migration. Add a forward artifact.
- Never place “run this Python script next” instructions in schema SQL.
- Never write to a shared remote database from SQL Editor or a laptop except
  through the documented incident break-glass process.
- Report implemented/tested, merged, database-ready, deployed and accepted
  separately, with the environment and exact commit for each claim.

Database commit examples:

```text
feat(db-expand): add project membership facts
chore(data-migration): backfill project memberships
refactor(db-cutover): read canonical project memberships
refactor(db-contract): remove legacy permission table
fix(db): add forward repair for membership constraint
```

## Security

- Never commit real secrets or `.env` files
- If a secret leaks, rotate immediately and follow the cleanup steps in [SECURITY.md](SECURITY.md)

## License

Puppyone is licensed under the [Apache License 2.0](LICENSE).

By submitting a contribution (pull request, patch, or otherwise), you agree
that your contribution is licensed to the project and its users under the
Apache License 2.0, including the patent grant described in Section 3 of the
license. You also confirm that you have the right to make the contribution
under those terms (for example, that it is your own work, or that your
employer has authorized it).

No separate Contributor License Agreement (CLA) is required at this time —
Section 5 of the Apache 2.0 license governs all inbound contributions.
