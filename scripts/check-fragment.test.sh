#!/usr/bin/env bash
# Test of scripts/check-fragment.sh: builds a throwaway repo per case and checks the gate's verdict.
set -uo pipefail

GATE="$(cd "$(dirname "$0")" && pwd)/check-fragment.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0

new_repo() {
  rm -rf "$tmp/r" && mkdir "$tmp/r" && cd "$tmp/r" || exit 1
  git init -q -b master
  git config user.email test@example.com && git config user.name test
  mkdir -p packages/server/src packages/basalt-config/src apps/reference .changes/unreleased
  echo base > packages/basalt-config/src/a.ts && echo base > packages/server/src/a.ts && echo base > apps/reference/a.txt && touch .changes/unreleased/.gitkeep
  git add -A && git commit -qm 'chore: base'
  git checkout -q -b topic
}

commit() { # <message> <file>...
  local message="$1"; shift
  for f in "$@"; do mkdir -p "$(dirname "$f")"; echo "$RANDOM" >> "$f"; done
  git add -A && git commit -qm "$message"
}

fragment() { # <message> <package> [file]
  printf 'project: %s\nkind: Fixed\nbody: x\n' "$2" > ".changes/unreleased/${3:-$2-Fixed-1.yaml}"
  git add -A && git commit -qm "$1"
}

expect() { # <name> <want: pass|fail> [message-fragment]
  local out rc=0
  out="$(bash "$GATE" master 2>&1)" || rc=$?
  local got=pass; [[ $rc -ne 0 ]] && got=fail
  if [[ "$got" != "$2" ]] || { [[ -n "${3:-}" ]] && ! grep -qF -- "$3" <<<"$out"; }; then
    echo "FAIL $1: want $2, got $got (rc=$rc)"; echo "$out" | sed 's/^/    /'; failures=$((failures + 1))
  else
    echo "ok   $1"
  fi
}

new_repo; expect 'empty range passes' pass
new_repo; commit 'fix(api): handle x' packages/server/src/a.ts
expect 'fix on a package with no fragment fails and names changie' fail 'changie new --projects basalt-server'
new_repo; commit 'fix(api): handle x' packages/server/src/a.ts; fragment 'docs: note' basalt-server
expect 'a fragment of the package passes' pass
new_repo; commit 'feat: config key' packages/basalt-config/src/a.ts
expect 'feat on the other package with no fragment fails and names it' fail 'changie new --projects basalt-config'
new_repo; commit 'feat: config key' packages/basalt-config/src/a.ts; fragment 'docs: note' basalt-config
expect 'a basalt-config fragment covers packages/basalt-config' pass
new_repo; commit 'feat: config key' packages/basalt-config/src/a.ts; fragment 'docs: note' basalt-server
expect 'a fragment of the other package does not count' fail 'released commits change basalt-config'
new_repo; commit 'feat: both' packages/basalt-config/src/a.ts packages/server/src/a.ts; fragment 'docs: note' basalt-config
expect 'a commit on both packages needs a fragment of each' fail 'released commits change basalt-server'
new_repo; commit 'feat: both' packages/basalt-config/src/a.ts packages/server/src/a.ts; fragment 'docs: one' basalt-config; fragment 'docs: two' basalt-server
expect 'a fragment of each passes' pass
new_repo; printf 'kind: Fixed\nbody: x\n' > .changes/unreleased/Fixed-1.yaml && git add -A && git commit -qm 'docs: note'
expect 'a fragment without a package fails' fail 'names no package'
new_repo; fragment 'docs: note' basalt-other
expect 'a fragment of an unknown package fails' fail 'names no package'
new_repo; commit 'feat: new thing' packages/server/src/a.ts
expect 'feat with no fragment fails' fail
new_repo; commit 'fix: handle x' packages/server/src/a.ts; commit 'docs: lead' .changes/unreleased/basalt-server.lead.md
expect 'a lead alone is no fragment' fail
new_repo; commit $'feat: no user-visible effect\n\nChangelog: none' packages/server/src/a.ts
expect 'a feat with the Changelog: none trailer passes' pass
new_repo; commit 'chore: tidy' packages/server/src/a.ts
expect 'chore passes without a fragment' pass
new_repo; commit 'fix(reference): typo' apps/reference/a.txt
expect 'fix outside the packages passes' pass
new_repo; commit 'fix: test only' packages/server/src/a.test.ts
expect 'fix touching only tests passes' pass
new_repo; commit 'fix: test support' packages/server/test/support/a.ts packages/server/tests/a.ts packages/server/src/a.test.tsx
expect 'fix touching only test support passes' pass
new_repo; commit 'fix: the template' packages/server/template/test/a.ts
expect 'fix of a test directory that ships fails without a fragment' fail
new_repo; commit $'fix: never shipped\n\nChangelog: none' packages/server/src/a.ts
expect 'the Changelog: none trailer passes' pass
new_repo; commit 'fix!: break x' packages/server/src/a.ts
expect 'a breaking fix with no fragment fails' fail
for message in 'perf: faster x' 'revert: drop x' 'Revert "feat: x"' 'refactor!: drop x' \
  $'refactor: drop x\n\nBREAKING CHANGE: x is gone'; do
  subject="${message%%$'\n'*}"
  new_repo; commit "$message" packages/server/src/a.ts
  expect "$subject with no fragment fails" fail 'changie new --projects basalt-server'
  fragment 'docs: note' basalt-server
  expect "$subject with a fragment passes" pass
done
new_repo; git checkout -q master && fragment 'chore: old fragment' basalt-server && git checkout -q topic && git merge -q --ff-only master
git rm -q .changes/unreleased/basalt-server-Fixed-1.yaml
printf 'project: basalt-server\nkind: Fixed\nbody: x\n' > .changes/unreleased/basalt-server-Fixed-2.yaml
commit 'fix(api): handle x' packages/server/src/a.ts
expect 'a fragment pruned and re-added as a rename still counts as added' pass

exit $((failures > 0))
