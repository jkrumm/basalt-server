#!/bin/zsh
# The reference app's process: the ProgramArguments of its LaunchAgent, run through `current`. It names the version
# after the release directory, reads the one secret and hands over to Bun. PORT, HOST, APP_ENV, PGHOST and PGUSER come
# from the plist. Anything missing ends in one line and exit 78, which launchd retries slowly. No secret value is printed.
set -u

refuse() { print -u2 "basalt-reference: $*; refusing to start"; exit 78; }

release="${0:A:h:h}"  # :A resolves `current`, so a later switch does not move a running process
sha="${release:t}"
[[ ${#sha} == 40 && "$sha" != *[^0-9a-f]* ]] || refuse "${release} is not a release directory named after a commit"

# The host's file naming where the token lives (API_TOKEN=<reference>): this repo is public and names no secret.
tpl="$HOME/.basalt-reference/env.tpl"
[[ -f "$tpl" ]] || refuse "$tpl is missing"
command -v pg_isready >/dev/null || refuse "pg_isready is not on PATH"
# A login starts Postgres and this agent together, and launchd retries a refusal only after 60 s: wait for it here.
tries=0
until pg_isready -q -h "${PGHOST:-/tmp}"; do
  (( ++tries < 60 )) || refuse "Postgres does not accept connections"
  sleep 1
done
exports=$(secrets-run export --env-file="$tpl" 2>/dev/null) || refuse "a reference in $tpl does not resolve"
eval "$exports"
[[ -n "${API_TOKEN:-}" ]] || refuse "$tpl gives no API_TOKEN"

export GIT_SHA="$sha"
export API_TOKENS="ops:$API_TOKEN"
unset API_TOKEN
# A peer login over the socket: no password, the host and the role are PGHOST and PGUSER.
export DATABASE_URL="postgres:///basalt_reference"
# Elysia reads it to leave schema details out of a 422.
export NODE_ENV=production

cd "$release" || refuse "cannot enter ${release}"
exec bun apps/reference/src/index.ts
