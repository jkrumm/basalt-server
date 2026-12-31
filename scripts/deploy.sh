#!/usr/bin/env bash
# Deploy and probe the reference app on its host, where launchd runs it.
#
#   deploy.sh [deploy]   release origin/master and switch to it; back to the last healthy release if it never answers
#   deploy.sh verify     read-only: the service is loaded, healthy, on the recorded commit, guards its notes, and, with an
#                        OTLP endpoint set, has sent telemetry from that commit
#   deploy.sh version    print the recorded commit
#
#   ~/.basalt-reference/releases/<sha>   a clean export of that commit with its own node_modules
#   ~/.basalt-reference/current          the release launchd runs
#   ~/.basalt-reference/deployed-sha     the last commit that answered healthy
#
# DRY_RUN=1 prints what a deploy would do and changes nothing. The other BASALT_REFERENCE_* variables are for the test.
set -uo pipefail
# Appended, so that what the caller put on PATH wins.
PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin"

LABEL=com.jkrumm.basalt-reference
REPO="${BASALT_REFERENCE_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
ROOT="${BASALT_REFERENCE_ROOT:-$HOME/.basalt-reference}"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
ERR_LOG="$HOME/Library/Logs/basalt-reference.err.log" # the plist's StandardErrorPath
MARKER="$ROOT/deployed-sha"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
BASE_URL=http://127.0.0.1:7741 # the plist's PORT
HEALTH_WAIT_SECS="${BASALT_REFERENCE_HEALTH_WAIT_SECS:-60}"
KEEP_RELEASES=3
TELEMETRY_WAIT_SECS="${BASALT_REFERENCE_TELEMETRY_WAIT_SECS:-120}"
TELEMETRY_POLL_SECS=10
TELEMETRY_WINDOW_MINUTES=15
DOMAIN="gui/$(id -u)"

log() { echo "[deploy] $*"; }
die() {
  echo "[deploy] ERROR: $*" >&2
  exit 1
}

loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }
deployed_sha() { [[ -s "$MARKER" ]] && head -n 1 "$MARKER"; }
health() { curl -fsS -m 2 "$BASE_URL/health" 2>/dev/null; }
healthy_on() { # <body> <sha>
  [[ "$1" == *'"status":"ok"'* && "$1" == *"\"version\":\"$2\""* ]]
}

wait_healthy() { # <sha>
  local deadline=$((SECONDS + HEALTH_WAIT_SECS))
  while ((SECONDS < deadline)); do
    healthy_on "$(health)" "$1" && return 0
    sleep 1
  done
  return 1
}

# A rename over the old link: `current` always names a release.
switch_current() { # <sha>
  local next="$CURRENT.next"
  rm -f "$next" && ln -s "releases/$1" "$next" || return 1
  # BSD mv needs -h and GNU mv -T to replace a link to a directory instead of moving into it.
  mv -fh "$next" "$CURRENT" 2>/dev/null || mv -fT "$next" "$CURRENT"
}

log_size() { if [[ -f "$ERR_LOG" ]]; then wc -c <"$ERR_LOG" | tr -d ' '; else echo 0; fi; }

# The error log keeps the lines of earlier runs: only what it gained since it had <size> bytes can name this failure.
print_new_errors() { # <size>
  local size from=$1
  if [[ ! -f "$ERR_LOG" ]]; then
    log "there is no error log at $ERR_LOG" >&2
    return
  fi
  size=$(log_size)
  if ((size == from)); then
    log "the error log is unchanged since the switch: $ERR_LOG" >&2
    return
  fi
  # A log smaller than before was truncated or rotated: all of it is new.
  ((size > from)) || from=0
  log "new in $ERR_LOG since the switch:" >&2
  tail -c "+$((from + 1))" "$ERR_LOG" | tail -n 20 >&2
}

# launchd does not respawn a job within its minimum runtime of the last start: a restart that early leaves the
# port closed until that time has passed. Waiting first lets the old process serve meanwhile.
wait_out_throttle() {
  local info minimum pid age
  info=$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null)
  minimum=$(sed -n 's/^[[:space:]]*minimum runtime = //p' <<<"$info" | head -n 1)
  pid=$(sed -n 's/^[[:space:]]*pid = //p' <<<"$info" | head -n 1)
  [[ -n "$minimum" && -n "$pid" ]] || return 0
  # etime is [[days-]hours:]minutes:seconds
  age=$(ps -o etime= -p "$pid" 2>/dev/null |
    awk -F'[-:]' '{ split("1 60 3600 86400", unit, " "); for (i = NF; i > 0; i--) s += $i * unit[NF - i + 1]; print s }')
  [[ -n "$age" ]] && ((age < minimum)) || return 0
  log "the running process is ${age}s old: waiting until it is ${minimum}s, so that launchd starts the next one at once"
  sleep $((minimum - age))
}

restart() {
  if loaded; then
    wait_out_throttle
    launchctl kickstart -k "$DOMAIN/$LABEL"
  else
    launchctl bootstrap "$DOMAIN" "$PLIST"
  fi
}

build_release() { # <sha>
  local release="$RELEASES/$1"
  # `.complete` is written last: a release that has it is never rebuilt, so the running one is never touched.
  [[ -f "$release/.complete" ]] && return 0
  rm -rf "${release:?}"
  mkdir -p "$release" || return 1
  log "building release $1"
  if git -C "$REPO" archive "$1" | tar -x -C "$release" &&
    (cd "$release" && bun install --frozen-lockfile) &&
    touch "$release/.complete"; then
    return 0
  fi
  rm -rf "${release:?}"
  return 1
}

# Keeps the newest releases by their last deploy, and always the live one and the one to go back to.
prune() { # <live sha> <previous sha>
  local kept=1 sha
  [[ -n "$2" ]] && kept=2
  # shellcheck disable=SC2012 # the names are commit shas
  for sha in $(cd "$RELEASES" && ls -1t -- */.complete 2>/dev/null | sed 's|/.complete$||'); do
    [[ "$sha" == "$1" || "$sha" == "$2" ]] && continue
    if ((kept < KEEP_RELEASES)); then
      kept=$((kept + 1))
    else
      rm -rf "${RELEASES:?}/$sha"
    fi
  done
}

roll_back() { # <failed sha> <previous sha> <error log size before the switch>
  echo "[deploy] ERROR: $1 did not answer healthy within ${HEALTH_WAIT_SECS}s; last answer: $(health || echo none)" >&2
  print_new_errors "$3"
  if [[ -n "$2" ]]; then
    switch_current "$2" || die "could not switch current back to $2"
    restart || die "current is back on $2, but the service did not restart"
    wait_healthy "$2" || die "current is back on $2, which does not answer healthy either"
    die "deploy of $1 failed; $2 runs again"
  fi
  if [[ "$(deployed_sha)" == "$1" ]]; then
    die "$1 is the recorded release and there is no other one to go back to"
  fi
  # Nothing healthy ever ran: unload, rather than let launchd start a broken release forever.
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
  rm -f "$CURRENT"
  die "deploy of $1 failed and there is no previous release; the service is unloaded"
}

deploy() {
  local sha previous="" logged
  if [[ -z "${DRY_RUN:-}" ]]; then
    git -C "$REPO" fetch --quiet origin master || die "git fetch origin master failed"
  fi
  sha=$(git -C "$REPO" rev-parse --verify --quiet origin/master) || die "no origin/master in $REPO"
  previous=$(deployed_sha)
  [[ "$previous" != "$sha" && -f "$RELEASES/$previous/.complete" ]] || previous=""

  if [[ -n "${DRY_RUN:-}" ]]; then
    log "dry run, nothing is changed (origin/master as last fetched)"
    git -C "$REPO" merge-base --is-ancestor HEAD origin/master ||
      log "would refuse: HEAD of $REPO is not on origin/master"
    log "release $sha into $RELEASES/$sha and run bun install --frozen-lockfile in it"
    log "point $CURRENT at it and $(loaded && echo "restart" || echo "load") $LABEL"
    log "wait up to ${HEALTH_WAIT_SECS}s for $BASE_URL/health to report it, then write $MARKER"
    log "if it does not: $([[ -n "$previous" ]] && echo "back to $previous" || echo "no earlier healthy release to go back to")"
    return 0
  fi

  git -C "$REPO" merge-base --is-ancestor HEAD origin/master || die "HEAD of $REPO is not on origin/master"
  [[ -f "$PLIST" ]] || die "$PLIST is not installed on this host"
  build_release "$sha" || die "building release $sha failed; nothing was switched"

  log "switching to $sha"
  logged=$(log_size)
  switch_current "$sha" || die "could not point current at $sha"
  if ! { restart && wait_healthy "$sha"; }; then
    roll_back "$sha" "$previous" "$logged"
  fi

  echo "$sha" >"$MARKER.next" && mv -f "$MARKER.next" "$MARKER" || die "$sha runs, but writing $MARKER failed"
  touch "$RELEASES/$sha/.complete"
  prune "$sha" "$previous"
  log "$sha runs"
}

version() {
  deployed_sha || {
    echo "no deploy recorded: $MARKER is missing or empty" >&2
    return 1
  }
}

# Why the telemetry check does not apply on this host, or nothing when it does. Names a key, never a value.
telemetry_skip_reason() {
  if ! grep -q '^OTEL_EXPORTER_OTLP_ENDPOINT=' "$ROOT/env.tpl" 2>/dev/null &&
    ! plutil -extract EnvironmentVariables.OTEL_EXPORTER_OTLP_ENDPOINT raw "$PLIST" >/dev/null 2>&1; then
    echo "no OTEL_EXPORTER_OTLP_ENDPOINT in env.tpl or the plist"
  elif ! command -v agw >/dev/null 2>&1; then
    echo "agw is not on PATH"
  fi
}

# The result of an `agw hdx query` is an envelope whose `text` holds the tool's JSON; `bun -e` reads it from stdin.
hdx() { agw hdx query "$1" "$2" --format json 2>/dev/null; }
metric_source_id() {
  hdx clickstack_list_sources '{}' | bun -e \
    'const sources = JSON.parse(JSON.parse(await Bun.stdin.text()).text).sources; console.log(sources.find((s) => s.kind === "metric").id)' 2>/dev/null
}
uptime_points() { # <source id> <sha7>
  local since query
  since=$(date -u -v-"$TELEMETRY_WINDOW_MINUTES"M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
    date -u -d "$TELEMETRY_WINDOW_MINUTES minutes ago" +%Y-%m-%dT%H:%M:%SZ)
  query='{"sourceId":"'"$1"'","select":[{"aggFn":"count","metricType":"gauge","metricName":"process.uptime","alias":"points"}],'
  query+='"where":"ServiceName = \u0027basalt-reference\u0027 AND ResourceAttributes[\u0027service.version\u0027] = \u0027'"$2"'\u0027",'
  query+='"whereLanguage":"sql","startTime":"'"$since"'"}'
  hdx clickstack_table "$query" | bun -e \
    'console.log(Number(JSON.parse(JSON.parse(await Bun.stdin.text()).text).result.data[0].points))' 2>/dev/null
}

# A fresh process sends its first metrics after 60 s, so this polls: one `process.uptime` point of the deployed
# version in the last 15 minutes. A metric, not a span: an idle app sends no span, but its uptime leaves every minute.
verify_telemetry() { # <sha>
  local sha7="${1:0:7}" reason source_id="" points
  reason=$(telemetry_skip_reason)
  if [[ -n "$reason" ]]; then
    log "telemetry check skipped: $reason"
    return 0
  fi
  local attempts=$((TELEMETRY_WAIT_SECS / TELEMETRY_POLL_SECS + 1)) i
  for ((i = 0; i < attempts; i++)); do
    ((i > 0)) && sleep "$TELEMETRY_POLL_SECS"
    [[ -n "$source_id" ]] || source_id=$(metric_source_id)
    [[ -n "$source_id" ]] || continue
    points=$(uptime_points "$source_id" "$sha7")
    if [[ "${points:-0}" =~ ^[0-9]+$ ]] && ((points >= 1)); then
      log "telemetry: $sha7 reports"
      return 0
    fi
  done
  die "no telemetry from $sha7 in the last $TELEMETRY_WINDOW_MINUTES minutes"
}

verify() {
  local sha body code
  sha=$(version) || return 1
  loaded || die "$LABEL is not loaded"
  body=$(health) || die "$BASE_URL/health does not answer 200"
  healthy_on "$body" "$sha" || die "health is not ok on $sha: $body"
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$BASE_URL/notes")
  [[ "$code" == 401 ]] || die "GET /notes without a token answered $code, not 401"
  verify_telemetry "$sha"
  log "verified: $sha is healthy and its notes need a token"
}

case "${1:-deploy}" in
  deploy) deploy ;;
  verify) verify ;;
  version) version ;;
  *) die "unknown command: $1" ;;
esac
