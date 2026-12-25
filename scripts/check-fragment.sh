#!/usr/bin/env bash
# Release-notes gate (repo-standards release.md): a branch with a commit under the product paths that the release
# plan releases (levelOf in basalt-config's src/release/release-plan.ts: feat, fix, perf, revert, git's own 'Revert "..."' subject, a
# "!" on any type, a BREAKING CHANGE footer) must add a changie fragment under .changes/unreleased/. A commit that
# needs no release note says so with the trailer "Changelog: none" (a fix for a bug that never shipped).
# Each package has its own version line: the fragment names its package (`project:`), a commit that touches a
# package needs one of that package, and a fragment without a known package fails, since changie would drop it.
#
# usage: scripts/check-fragment.sh [base-ref]   (default origin/master; run inside the repo to check)
set -euo pipefail

BASE_REF="${1:-origin/master}"

# <directory>=<changie project>
PACKAGES=(packages/basalt-config=basalt-config packages/server=basalt-server)

cd "$(git rev-parse --show-toplevel)"

# Every unreleased fragment, whatever the range: changie skips one with no or an unknown project in silence.
unowned=()
for fragment in .changes/unreleased/*.yaml; do
  [[ -e "$fragment" ]] || continue
  grep -qxE 'project: (basalt-config|basalt-server)' "$fragment" || unowned+=("$fragment")
done
if [[ ${#unowned[@]} -gt 0 ]]; then
  {
    echo "check-fragment: a fragment names no package, so no release would carry it:"
    printf '  %s\n' "${unowned[@]}"
    echo "Add 'project: basalt-config' or 'project: basalt-server' (bunx changie new --projects <package>)."
  } >&2
  exit 1
fi

if ! git rev-parse --verify --quiet "$BASE_REF^{commit}" >/dev/null; then
  echo "check-fragment: $BASE_REF not found; gate skipped" >&2
  exit 0
fi
base="$(git merge-base "$BASE_REF" HEAD)"

# The fragments the branch adds. A package's lead is no change, so it is no fragment.
added=()
while IFS= read -r fragment; do
  [[ -n "$fragment" ]] && added+=("$fragment")
done < <(git diff --name-only --no-renames --diff-filter=A "$base" HEAD -- '.changes/unreleased/*.yaml')

releases() { # <commit>; the header and footer rules of levelOf
  local subject header='^[[:alnum:]_]+(\([^\)]*\))?(!)?:'
  subject="$(git log -1 --format=%s "$1")"
  [[ "$subject" == 'Revert "'* ]] && return 0
  [[ "$subject" =~ $header ]] || return 1
  [[ -n "${BASH_REMATCH[2]}" || "$subject" =~ ^(feat|fix|perf|revert)[\(:] ]] && return 0
  git log -1 --format=%B "$1" | grep -E '^BREAKING[ -]CHANGE: ' >/dev/null
}

has_fragment() { # <project>
  local fragment
  for fragment in ${added[@]+"${added[@]}"}; do
    git show "HEAD:$fragment" | grep -qxF "project: $1" && return 0
  done
  return 1
}

failed=0
for entry in "${PACKAGES[@]}"; do
  dir="${entry%%=*}" project="${entry##*=}"
  offenders=()
  while IFS= read -r commit; do
    [[ -n "$commit" ]] || continue
    releases "$commit" || continue
    git log -1 --format=%B "$commit" | grep -qix 'Changelog: none' && continue
    # What a user of the package can notice: its directory without test files, as the release plan reads it.
    [[ -n "$(git diff-tree --no-commit-id --name-only -r "$commit" -- "$dir" ':(exclude)**/*.test.ts' \
      ':(exclude)**/*.test.tsx' ":(exclude)$dir/test" ":(exclude)$dir/tests")" ]] || continue
    offenders+=("$(git log -1 --format='%h %s' "$commit")")
  done < <(git log --no-merges --format=%H "$base..HEAD")

  [[ ${#offenders[@]} -gt 0 ]] || continue
  has_fragment "$project" && continue
  failed=1
  {
    echo "check-fragment: released commits change $project, and the branch adds no release-note fragment for it:"
    printf '  %s\n' "${offenders[@]}"
    echo "Write one sentence for the user, in the same commit:"
    echo "  bunx changie new --projects $project --kind <Added|Changed|Fixed|Removed|Security> --body \"<sentence>\" --interactive=false"
    echo "A change with no user-visible effect carries the trailer 'Changelog: none' in its commit message."
  } >&2
done
exit "$failed"
