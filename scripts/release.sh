#!/usr/bin/env bash
# The front door to a release (make release-dry, make release). It releases origin/master, never the local
# tree: preview, one confirmation on the version, the release workflow, the publish workflow it dispatches, then
# the registry until it serves that version. Nobody dispatches either workflow by hand.
#
# usage: scripts/release.sh <dry|release> <package>
# exit: 0 done or nothing due, 1 refused or failed, 2 usage,
#       3 published and the registry still serves the previous version (do not release again)

REPO=jkrumm/basalt-server
REGISTRY_TIMEOUT="${REGISTRY_TIMEOUT:-3600}"
REGISTRY_INTERVAL="${REGISTRY_INTERVAL:-10}"
RUN_APPEAR_TIMEOUT=180

die() {
  echo "release: $*" >&2
  exit 1
}

# registry_version <name>[@<version>]: prints what the registry serves, nothing when it has no such thing.
# Returns 1 when the registry could not be asked, which is not an answer.
registry_version() {
  local out errors
  errors=$(mktemp)
  if out=$(npm view "$1" version --prefer-online 2>"$errors"); then
    rm -f "$errors"
    echo "$out"
    return 0
  fi
  if grep -q E404 "$errors"; then
    rm -f "$errors"
    return 0
  fi
  cat "$errors" >&2
  rm -f "$errors"
  return 1
}

# await_registry <name> <wanted version> <version served before the release>
await_registry() {
  local name="$1" want="$2" before="$3" got='' deadline=$((SECONDS + REGISTRY_TIMEOUT))
  while :; do
    # A read that fails is retried: only an answer, or the deadline, ends the wait.
    got=$(registry_version "$name" 2>/dev/null) || got=''
    if [ "$got" = "$want" ]; then
      echo "published: the registry serves $name@$want"
      return 0
    fi
    [ "$SECONDS" -lt "$deadline" ] || break
    sleep "$REGISTRY_INTERVAL"
  done
  if [ -n "$got" ] && [ "$got" = "$before" ]; then
    echo "release: the publish run succeeded and the registry still serves $name@$got after ${REGISTRY_TIMEOUT}s: still propagating. Check \`npm view $name version\` later; do not release again." >&2
    return 3
  fi
  echo "release: the registry serves '${got:-nothing readable}' for $name, not $want, after ${REGISTRY_TIMEOUT}s: look at the publish run before releasing again." >&2
  return 1
}

# The ids of the workflow's runs with this title, newest first.
runs_titled() {
  gh run list --repo "$REPO" --workflow "$1" --event workflow_dispatch --limit 30 \
    --json databaseId,displayTitle --jq ".[] | select(.displayTitle == \"$2\") | .databaseId"
}

# follow <workflow> <title> <ids that existed before the dispatch>: waits for the new run and for its result.
follow() {
  local workflow="$1" title="$2" before="$3" id='' deadline=$((SECONDS + RUN_APPEAR_TIMEOUT))
  while [ -z "$id" ]; do
    id=$(runs_titled "$workflow" "$title" | grep -vxF -f <(printf '%s\n' "$before") | head -n 1) || id=''
    [ -n "$id" ] && break
    [ "$SECONDS" -lt "$deadline" ] || die "no run '$title' of $workflow appeared within ${RUN_APPEAR_TIMEOUT}s"
    sleep 5
  done
  echo "$title: https://github.com/$REPO/actions/runs/$id"
  gh run watch "$id" --repo "$REPO" --exit-status --interval 10 >/dev/null ||
    die "'$title' failed: https://github.com/$REPO/actions/runs/$id"
}

confirm() {
  local typed=''
  printf 'Type %s to release it: ' "$1"
  read -r typed || true
  echo
  [ "$typed" = "$1" ] || die "not confirmed: nothing was released"
}

# Sourced by its test: the functions above only.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then
  return 0
fi

set -euo pipefail

mode="${1:-}"
name="${2:-}"
case "$mode" in
  dry | release) ;;
  *)
    echo "usage: $0 <dry|release> <package>" >&2
    exit 2
    ;;
esac
if [ -z "$name" ]; then
  echo "release: PKG is required, there is no default: make release PKG=basalt-config" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
# release-notes.ts runs the changie that package.json pins from node_modules: a fresh worktree has none until it is installed.
if [ ! -f node_modules/changie/npm/changie.js ]; then
  bun install --frozen-lockfile >&2
fi
git fetch --quiet --tags origin master
sha=$(git rev-parse origin/master)
json=$(bun scripts/release-plan.ts "$name" --sha "$sha" --json)
bun scripts/release-plan.ts "$name" --sha "$sha"
[ "$mode" = release ] || exit 0

field() { jq -r "$1 // empty" <<<"$json"; }
previous=$(field .previous)
resume=0
if [ "$(field .due)" = true ]; then
  refusal=$(field .refusal)
  [ -z "$refusal" ] || die "$refusal"
  version=$(field .version)
else
  # A release whose publish failed is tagged and not on npm: publish that tag again.
  [ -n "$previous" ] || exit 0
  served=$(registry_version "$name@$previous") || die "cannot read the registry"
  [ -z "$served" ] || exit 0
  echo "$name@$previous is tagged and the registry does not serve it: it is published again."
  version="$previous"
  resume=1
fi

gh auth status >/dev/null 2>&1 || die "gh is not authenticated"
before=$(registry_version "$name") || die "cannot read the registry"
# Without the name on npm there is no trusted publisher, and a tag would be cut that nothing can publish.
[ -n "$before" ] || die "$name is not on npm yet: run scripts/npm-bootstrap.sh $name first (docs/release.md)"
# release.yml refuses a commit ci has not passed, and that refusal is a red run on the commit: ask before dispatching.
if [ "$resume" = 0 ]; then
  green=$(gh run list --repo "$REPO" --workflow ci.yml --commit "$sha" --event push \
    --json conclusion --jq 'any(.[]; .conclusion == "success")') || die "cannot read ci's runs"
  [ "$green" = true ] || die "ci has no successful push run on $sha: wait for it, then release again"
fi

confirm "$version"

tag="$name@$version"
publish_before=$(runs_titled publish.yml "publish $tag")
if [ "$resume" = 1 ]; then
  gh workflow run publish.yml --repo "$REPO" --ref "$tag"
else
  release_before=$(runs_titled release.yml "release $tag")
  gh workflow run release.yml --repo "$REPO" --ref master \
    -f "package=$name" -f "version=$version" -f "sha=$sha"
  follow release.yml "release $tag" "$release_before"
fi
follow publish.yml "publish $tag" "$publish_before"
await_registry "$name" "$version" "$before"
