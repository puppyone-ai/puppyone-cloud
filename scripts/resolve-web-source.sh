#!/usr/bin/env bash
# Output an immutable Docker build context for the current release. The staging
# checkout runs before any public build arguments are bound, without a token.
set -euo pipefail
case "$RELEASE_ENVIRONMENT" in
  production)
    context=frontend
    revision="$GITHUB_SHA"
    repository=puppyone-ai/puppyone-cloud
    ;;
  staging)
    revision=$(cat backend/deploy/qubits-web.sha)
    [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || { echo "Expected a full Web commit ID" >&2; exit 1; }
    repository=puppyone-ai/puppyone
    checkout=$(mktemp -d "$RUNNER_TEMP/web-source.XXXXXXXX")
    git init -q "$checkout"
    git -C "$checkout" remote add origin "https://github.com/$repository.git"
    git -C "$checkout" sparse-checkout set --cone web
    GIT_TERMINAL_PROMPT=0 git -C "$checkout" fetch --no-tags --depth=1 --filter=blob:none origin "$revision"
    git -C "$checkout" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$checkout" rev-parse HEAD)" = "$revision"
    context="$checkout/web"
    ;;
  *) echo "Unknown Web release environment" >&2; exit 1 ;;
esac
for file in Dockerfile package.json package-lock.json; do
  test -f "$context/$file" || { echo "Missing Web $file" >&2; exit 1; }
done
printf 'context=%s\nrevision=%s\nrepository=%s\n' "$context" "$revision" "$repository" >> "$GITHUB_OUTPUT"
printf 'Web source: [%s@%s](https://github.com/%s/commit/%s)\n' "$repository" "$revision" "$repository" "$revision" >> "$GITHUB_STEP_SUMMARY"
