#!/usr/bin/env bash
# Parses every pending fragment with changie, for both packages. That takes seconds, so it runs only when what changie
# reads differs from the merge base with the base ref: .changes/ or .changie.yaml (untracked files included) or the
# changie pin. Without a merge base it always runs.
#
# usage: scripts/check-changie.sh [base-ref]   (default origin/master; run inside the repo to check)
set -euo pipefail

BASE_REF="${1:-origin/master}"

cd "$(git rev-parse --show-toplevel)"

pin() { grep -F '"changie":' || true; }

unchanged() {
  local base untracked
  base=$(git merge-base "$BASE_REF" HEAD 2>/dev/null) || return 1
  git diff --quiet "$base" -- .changes .changie.yaml || return 1
  untracked=$(git ls-files --others -- .changes .changie.yaml) || return 1
  [[ -z "$untracked" ]] || return 1
  [[ "$(git show "$base:package.json" | pin)" == "$(pin <package.json)" ]]
}

if unchanged; then
  echo "changie: fragments, config and pin as at the merge base with $BASE_REF; skipped"
  exit 0
fi

for project in basalt-config basalt-server; do
  bunx --no-install changie batch 999.0.0 --project "$project" --dry-run >/dev/null
done
