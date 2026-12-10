#!/usr/bin/env bash
# The one step npm needs from a person, once per package: npm sets a trusted publisher only on a package that
# exists. This creates the name with an empty 0.0.0 placeholder and lets publish.yml of this repo publish it
# without a token. The login lives in a throwaway npmrc and is logged out at the end.
#
# Run it in a terminal on a machine with a browser, signed in to the npm account that owns the package (2FA on).
# The release has to follow within two days, or npm drops the unused publisher (docs/release.md).
#
# usage: scripts/npm-bootstrap.sh <basalt-config|basalt-server>
set -euo pipefail

name="${1:-}"
case "$name" in
  basalt-config | basalt-server) ;;
  *)
    echo "usage: $0 <basalt-config|basalt-server>" >&2
    exit 2
    ;;
esac

# The web login shows its 2FA step only with a TTY: without one, publish dies with EOTP after a good login.
if [ ! -t 0 ] || [ ! -t 1 ]; then
  echo "npm-bootstrap: needs a terminal on stdin and stdout, run it in your own shell (not through a pipe, redirect or the '!' prefix)" >&2
  exit 1
fi

# `npm trust` exists from npm 11.15.
node -e '
  const [major, minor] = process.argv[1].split(".").map(Number)
  process.exit(major > 11 || (major === 11 && minor >= 15) ? 0 : 1)
' "$(npm --version)" || {
  echo "npm-bootstrap: npm 11.15 or later is needed, this is $(npm --version). Run it from outside a repo whose .nvmrc pins an older Node, or under a newer Node (fnm use <version>)." >&2
  exit 1
}

scratch=$(mktemp -d)
export npm_config_userconfig="$scratch/npmrc"
trap 'npm logout >/dev/null 2>&1 || true; rm -rf "$scratch"' EXIT
cd "$scratch"

npm login --auth-type=web

if npm view "$name" version --prefer-online >/dev/null 2>&1; then
  echo "$name is on npm already: no placeholder is published"
else
  mkdir placeholder
  cat >placeholder/package.json <<JSON
{
  "name": "$name",
  "version": "0.0.0",
  "description": "Placeholder. Install 1.0.0 or later.",
  "license": "Apache-2.0",
  "repository": { "type": "git", "url": "git+https://github.com/jkrumm/basalt-server.git" }
}
JSON
  echo "Placeholder for $name. Install 1.0.0 or later." >placeholder/README.md
  (cd placeholder && npm publish --access public)
fi

npm trust github "$name" --repo jkrumm/basalt-server --file publish.yml --allow-publish --yes
npm trust list "$name"
echo "npm-bootstrap: done. Release within two days: make release PKG=$name"
