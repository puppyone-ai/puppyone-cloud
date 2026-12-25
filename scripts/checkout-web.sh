#!/usr/bin/env bash
# Export a disposable Web fixture for cross-repository tests. Never build a
# hosted release from this directory. Refuse to merge into existing local files.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${GITHUB_BASE_REF:-${GITHUB_REF_NAME:-$(git branch --show-current)}}" in
  main) branch=main ;;
  *) branch=qubits ;;
esac
if [[ -e frontend || -L frontend ]]; then
  echo 'A frontend path already exists. Use a clean worktree for integration tests.' >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init --quiet "$tmp"
git -C "$tmp" remote add origin https://github.com/puppyone-ai/puppyone.git
git -C "$tmp" fetch -q --depth=1 --no-tags --filter=blob:none origin "refs/heads/$branch"
sha=$(git -C "$tmp" rev-parse FETCH_HEAD)
echo "Testing puppyone-ai/puppyone@$sha /web"
git -C "$tmp" sparse-checkout set --cone web
git -C "$tmp" checkout --quiet --detach "$sha"
test -f "$tmp/web/Dockerfile"
mv "$tmp/web" frontend
