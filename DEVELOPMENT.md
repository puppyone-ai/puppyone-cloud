# Development and Release Flow

Adopted on 2026-12-10. All development and CI/CD in this repository follows this document. Where another document describes branches differently, this one wins.

**In one sentence: `qubits` is for testing, `main` is for releasing. Big changes are finished on their own branch before they enter `qubits`, and `main` only takes `qubits`.**

How this document is organised:

- Sections 1–5: branches. What each one is for, which way they merge, and where releases come from.
- Section 6: how each kind of branch is merged.
- Section 7: CI/CD.
- Sections 8–9: how community contributors take part, and what is not in place yet.

"The owner" below means the repository owner, who approves releases.

## 1. What each branch is for

| Branch | Purpose | Branch from | Merges into | Lifetime | Rules |
|---|---|---|---|---|---|
| `main` | What runs in production. Merging deploys automatically | — | — | Permanent | Only accepts merges from `qubits`, approved by the owner |
| `qubits` | Testing and integration. Every push deploys to staging | — | `main` | Permanent | Holds only finished work, so it can be released at any time |
| `refactor/<name>` | One big change: a large refactor, or a feature that takes more than 1–2 days | `qubits` | `qubits`, once, when finished | Until finished | One branch per big change. `qubits` is merged into it daily. Merging it into `qubits` needs the owner's approval and happens right after a release |
| `try/<name>` | An experiment we may not keep | `qubits` | Never | Any | Must not be merged into `qubits`. If we decide to do it, start a `refactor/` or `feat/` branch |
| `fix/<description>` | Bug fixes, including urgent ones | `qubits` | `qubits` | 1–2 days | Merge once checks pass and it has been reviewed |
| `feat/<description>` | Small features | `qubits` | `qubits` | 1–2 days | If it takes longer than 1–2 days, use `refactor/` |
| `chore/<description>` | Docs, CI, dependencies, cleanup | `qubits` | `qubits` | 1–2 days | Same as `fix/` |
| `claude/…`, `codex/…`, `agy/…` and similar | Short branches named by AI tools | `qubits` | `qubits` | 1–2 days | Treated as `fix/` or `feat/`. **Big changes and experiments must not use these prefixes**: use `refactor/` or `try/` |
| `revert-…` | Created by GitHub's Revert button | `qubits` | `qubits` | Same day | Treated as `fix/` |
| `dependabot/…`, `bot/…` | Created by bots | `qubits` | `qubits` | Managed by the bot | People do not push to them |

**No longer created:**

- `hotfix/`, `release/`, `temp/`, `newmu`;
- `feature/` and `bugfix/`: use `feat/` and `fix/`;
- `perf/`, `docs/`, `ci/`: use `fix/` or `chore/`.

**Branch names:**

- Lowercase words joined by hyphens. No spaces, underscores, capitals or double hyphens (`--`).
- Keep the description short and include the issue number if there is one. For example `fix/482-save-drops-text`, `refactor/markdown-engine`, `try/voice-input`.
- AI branches start the description with what they do, for example `claude/fix-save-drops-text`.

These rules are based on [Conventional Branch 1.1.0](https://conventionalbranch.org/), trimmed to fit our flow.

## 2. Two directions: don't mix them up

```
qubits          ---fix A----o----fix B----o----fix C----o-------------o-------->
                            | [1]         | [1]         | [1]         ^ [2]
                            v             v             v             |
refactor/xxx    o-----------o-------------o-------------o-------------+
```

- **[1]** Daily: **merge `qubits` into the refactor branch.** As fixes A, B and C land on `qubits`, the refactor branch picks them up, so the final merge back has few conflicts.
- **[2]** Once: when the refactor is finished, **merge the refactor branch into `qubits`**. Then delete the refactor branch.

Until the refactor is finished, `qubits` contains none of its code, so `qubits` can be released at any time.

## 3. Where releases come from

```
                                   to prod                     to prod
main            ======================o===========================o============>
                                      ^ [2] review                ^ [2] review
                                      |                           |
qubits          ------fix A-----o-----o-----fix B-------o---------o---fix C---->
                                | [1]                   | [1]
                                v                       v
                             staging                 staging
```

- **[1]** Every push to `qubits` deploys to staging automatically. Staging plays the role of the desktop's internal test build.
- **[2]** After the owner approves, `qubits` is merged into `main`, which deploys to production automatically. **The merge is the release; there is no separate version number.**

## 4. A full week

Time runs left to right. Each horizontal line is a branch.

```
                       Mon          Tue         Wed         Thu         Fri      next Mon

                            to prod               to prod                   to prod
main                  ========o=====================o=========================o==========>
(what users get)              ^ [1]                 ^ [3]                     ^ [5]
                              | review              | review                  | review
qubits                --fix A-o---o---------o-fix B-o---o----fix C-o----------o---------->
(always releasable)               | [2]     |           |          ^ [4] refactor lands
                                  v         v           v          |
refactor/markdown     o-ongoing---o---------o-----------o----------+ [6] delete
(one per refactor)
```

- **[1]** Monday: fix A lands on `qubits`. After the owner approves, `qubits` is merged into `main` and it goes to production.
- **[2]** Daily: `qubits` is merged into the refactor branch.
- **[3]** Wednesday: fix B is urgent. It lands on `qubits`, the owner approves, and it reaches `main` the same day. Urgent fixes take the same path; there are no hotfix branches.
- **[4]** Thursday, right after a release: the refactor, already tested on its own branch, is merged into `qubits` in one go.
- **[5]** Friday: after the owner approves, `qubits` is merged into `main` and it goes to production. This release includes the refactor.
- **[6]** The refactor branch is deleted once it has been merged.

Fixes A, B and C are each a short `fix/` branch, merged into `qubits` within a day or two. Their own lines are not drawn.

## 5. Rules

1. **`main` only takes `qubits`.** There are no hotfix branches; urgent fixes also go `qubits` → `main`.
2. **`qubits` holds only finished work.** Half-done big changes stay out, so `qubits` can always be released as it is.
3. **Small changes** (bug fixes, small features, urgent fixes): open a short `fix/`, `feat/` or `chore/` branch from `qubits` and merge it back within a day or two.
4. **Big changes:**
   - Open one `refactor/<name>` per big change. Don't share a branch between big changes: when one is finished and another isn't, the whole branch is stuck again.
   - Merge `qubits` into the refactor branch daily (not the other way round), so the final merge doesn't drown in conflicts.
   - Before merging into `qubits`, run the full checks and test a build on the refactor branch itself.
   - Merge into `qubits` in one go, right after a release. If `qubits` breaks afterwards, revert that merge as a whole so it doesn't block the next release.
5. **Review:** the owner reviews only two things: `qubits` → `main`, and `refactor/*` → `qubits`. Everything else relies on CI and AI review.
6. **After a release:** `main` and `qubits` should be the same code. If the merge left a merge commit on `main`, merge `main` back into `qubits`.
7. **Experiments** live on `try/<name>` and are never merged into `qubits`.
8. **Branch names** follow the table in section 1. Prefixes are not just labels: bots and gates recognise branches by their prefix.

One risk remains. Between [4] (the refactor lands on `qubits`) and [5] (the next release), an urgent fix can only reach `main` together with the refactor. That is why big changes are merged right after a release, and tested before they are merged.

## 6. How each kind of branch is merged

The table lists every allowed merge direction. **Anything not in the table is not allowed**, for example `fix/` straight into `main`, or `try/` into `qubits`.

| From → to | Who merges, and how | Before merging | Merge method | Afterwards |
|---|---|---|---|---|
| `fix/`, `feat/`, `chore/`, AI branches, `revert-…` → `qubits` | Open a PR. `qubits` is protected; nobody can push to it directly | The PR checks in section 7 are green, and AI review has looked at it | Merge commit (the only method this repository allows) | Delete the branch |
| A community fork's branch → `qubits` | Open a PR; a maintainer reviews and merges it | Same as above. For a first-time contributor, a maintainer reviews the code first, then clicks "Approve and run workflows" so CI runs | Same as above | — |
| `dependabot/…`, `bot/…` → `qubits` | The bot opens a PR; a maintainer merges it | Checks are green | Same as above | Delete the branch |
| `qubits` → `refactor/<name>` | A bot merges daily. Until the bot exists, the refactor's lead merges by hand | No conflicts. On a conflict, the bot opens a PR for the refactor's lead to resolve | Merge commit. **Never rebase**: several people use a refactor branch, and a rebase rewrites commits they already have | — |
| `refactor/<name>` → `qubits` | Open a PR; it is merged **after the owner approves** | Full checks have run on the refactor branch (including the ones PRs normally skip) and a build has been tested. Merge right after a release | Merge commit, so `git revert -m 1 <merge commit>` undoes it in one step | Delete the refactor branch. If `qubits` breaks, revert the whole merge |
| `qubits` → `main` | A release PR. **Only the owner** can approve it | Checks are green on this `qubits` commit, and this commit has been deployed to staging and passed acceptance | Merge commit. **Never squash or rebase**: otherwise the commits on `main` no longer match `qubits`, and the next merge conflicts | Production deploys automatically. Then merge `main` back into `qubits` |
| `main` → `qubits` | After a release, a bot merges. Until the bot exists, the owner merges by hand | — | Merge commit, or fast-forward | Both branches are the same code again |
| `try/<name>` → anything | **Never merged** | — | — | If we decide to do it, start a new `refactor/` or `feat/` from `qubits` and move over what is needed |

Four hard rules:

1. **Nobody pushes directly to `main`**, and nobody force-pushes `main` or `qubits`.
2. **Pushed commits are never rewritten.** Others may already be using them, so no rebase and no force push. Local commits you haven't pushed yet can be rebased freely.
3. **One PR, one purpose.** Keep unrelated changes in separate PRs, so each one can be reverted on its own.
4. **If checks go red after a merge into `qubits`, whoever merged owns it.** If your change caused it, fix it right away, or revert. If it is a known flaky test, say so in the PR and rerun.

## 7. CI/CD: from a commit to production

- **CI** is the checks that run automatically on every change.
- **CD** is deploying to staging and production automatically once the checks pass.

```
======================================================================================
①  Write code on a branch from qubits: fix/ feat/ chore/ (big changes: refactor/)
======================================================================================
      │ open a PR into qubits; run the app tests locally, put results in the PR
      ▼
======================================================================================
②  PR checks (automatic): Gitleaks (secret scan) and database validation must pass.
    Changing a module also runs that module's tests
======================================================================================
      │ all green: merge into qubits
      ▼
======================================================================================
③  Deploy to staging (automatic, about 15 minutes): check the source → migrate the
    database → build images → upgrade staging and run acceptance
======================================================================================
      │ staging acceptance passes: release PR qubits → main
      ▼
======================================================================================
④  Release checks (automatic): the source must be qubits and the owner must approve;
    frontend build, backend tests, upgrade rehearsal (from both the staging and the
    production version), self-hosted install check
======================================================================================
      │ the owner approves: merge into main
      ▼
======================================================================================
⑤  Deploy to production (automatic): the same steps as ③, targeting production
======================================================================================
```

### What each workflow does

Workflow files live in `.github/workflows/`.

| Workflow | When it runs | What it does | Required? |
|---|---|---|---|
| `secret-scanning-gitleaks.yml` (Run Gitleaks) | Every PR, every push, weekly | Checks that no secrets were committed | Required on `qubits` and `main` |
| `validate-migrations.yml` (Database validation result) | Every PR, every push | Checks database migrations: history, manifest, RPC signatures, regression tests | Required on `qubits` |
| `hosts-and-architecture-tests.yml`, `desktop-login-e2e.yml`, `windows-agent-worker.yml` | PRs into `qubits` or `main` that change the matching directories | Host and architecture tests, desktop sign-in end-to-end test, Windows Agent worker | No |
| Supabase Preview (Supabase's GitHub integration, not a workflow file) | Every PR | Opens a preview database for the PR | No, advisory only |
| `main-release-gate.yml` (Main Release Gate) | PRs into `main` | The source must be `qubits`; if the author is not the owner, the owner must approve | Required on `main` |
| `frontend-build.yml` (Frontend Build), `backend-release.yml`, `release-upgrade-rehearsal.yml`, `self-hosted-install.yml` and others | PRs into `main` | Frontend build, full backend tests, upgrade rehearsal, self-hosted install check. A few more run when their directories change | `Frontend Build` is required |
| `migrate-staging.yml` (Deploy Database to Qubits) | Pushes to `qubits` | Check the source → migrate the staging database → build and publish images → upgrade staging and run acceptance | — |
| `migrate-production.yml` | Pushes to `main` | The same steps, targeting production | — |
| `post-deploy-stress.yml` | Daily | Git consistency stress test against staging | — |

### Run the checks locally first

PRs into `qubits` only run the database and secret checks automatically. **Run the app tests yourself**, and put the commands and results in the PR:

```bash
bash scripts/checkout-web.sh  # export a temporary sibling Web fixture for integration tests
cd backend
uv run ruff format --check . && uv run ruff check .
uv run pytest -q -m 'not e2e and not integration and not network'
cd ../frontend
npm ci
npm run lint && npm run build
```

If you change the database, Docker/S3 or the install flow, also run the commands from the matching workflow. See [Database Release & Operations](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/operations.md).

### Who can release

The keys for deploying staging and production live only in GitHub protected environments. Code in a PR cannot reach them. So:

- anyone can contribute code;
- only a merge into `qubits` deploys to staging;
- only a merge into `main`, approved by the owner, deploys to production.

## 8. How community contributors take part

This repository is public. External contributors follow these steps.

1. **Open an issue first for big changes.** Small bug fixes can go straight to a PR.
2. **Fork the repository and branch from `qubits`.** Name the branch as in section 1:
   ```bash
   git remote add upstream https://github.com/puppyone-ai/puppyone-cloud.git
   git fetch upstream
   git checkout -b fix/482-save-drops-text upstream/qubits
   ```
3. **Run the checks locally first.** The commands are in section 7. PRs into `qubits` don't run the app tests automatically, so put your local test commands and results in the PR.
4. **Open the PR into `qubits`, not `main`.** Describe what changed and how you tested it. Write commit subjects like `fix(editor): …` or `feat(chat): …` ([Conventional Commits](https://www.conventionalcommits.org/)).
5. **First contribution:** CI does not run automatically. A maintainer reviews the code, then clicks "Approve and run workflows".
6. **If checks are red:** first check whether your change caused it. If it is a known flaky test, say so in the PR; a maintainer confirms and reruns it.
7. **Merging:** a maintainer reviews the PR and merges it into `qubits`. It ships with the next `qubits` → `main`.
8. **Big community changes:** once agreed in the issue, a maintainer opens a `refactor/<name>` branch in this repository. Your PRs merge into that branch, and the finished branch merges into `qubits` in one go.

## 9. Not in place yet

**Gates**

- `main-release-gate.yml` still admits `hotfix/*` → `main`. It should accept only `qubits`.
- PRs into `qubits` need no review, and the app tests run locally. Community PRs rely on maintainer review.

**Bots**

None exist yet. These are done by hand:

- merging `qubits` into refactor branches daily;
- merging `main` back into `qubits` after a release;
- checking branch names.

**Old branches**

- There are 16 old `refactor/*` branches, 13 of them long since merged into `qubits`. Their names collide with the new rules, so they need cleaning up before the sync bot goes live.
- `newmu` has been unused since 2026-07-13 and is waiting to be deleted.

`CONTRIBUTING.md` now points to this document. Database branches named `db/…` are still allowed and are treated as `fix/` or `feat/`.
