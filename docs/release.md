# Releasing

Two packages, two version lines, tags `<package>@<version>`. A merge is not a release: a version goes out by
`make release PKG=<package>`, and nothing else dispatches a release workflow.

## A release

`make release-dry PKG=<package>` previews what `origin/master` would release: the last tag, the next version, the
commits that ask for it and the notes. It changes no file.

`make release PKG=<package>` shows the same preview, asks you to type the version, dispatches `release.yml`, follows
`publish.yml` and polls npm for up to an hour. It needs `gh` signed in with write access, `npm` and `jq`, and a
finished green `ci` run on the head of master; without one it refuses before it dispatches the release. Publishing an existing tag again (below) needs none.

Both targets install from the frozen lockfile, then call `basalt-release` from its source in
`packages/basalt-config/src/release`, never the published bin: a broken release of the tool can still be replaced.

The codes are those of `basalt-release`; `make` shows a failing recipe as `Error N` and exits 2 itself.

| Exit | Meaning |
|-|-|
| 0 | npm serves the version, or nothing is due |
| 1 | refused or failed; the line above says why |
| 2 | no `PKG` |
| 3 | published, and npm still serves the previous version: wait, do not release again |

## Version

From the conventional commits that touch `packages/<dir>` since the package's last tag, `*.test.ts`, `*.test.tsx` and
the package's own `test/` and `tests/` aside: `!` or `BREAKING CHANGE:` is a major (a minor while the major is 0), `feat` a minor, `fix`, `perf` and a revert a patch, and a commit that moves a `toolPins` entry of the manifest is a patch whatever its type. The first release is 1.0.0, or the `firstVersion` its manifest names (an exact x.y.z, such as `0.1.0`). A
`private` package is not released. The tree holds `0.0.0`: the tag is the version, written into the manifest by the
publish job.

## Notes

The notes are the package's changie fragments and its lead `.changes/unreleased/<package>.lead.md` that were added
(the lead: added or rewritten) since its last tag. Nothing is consumed or committed back, so there is no
`CHANGELOG.md`: the GitHub releases are the changelog. A first, minor or major release needs a lead, a patch takes
none, and no release goes out without a fragment.

A lead may open with `# <title>`, a few words a user would repeat. That line is kept out of the lead text and added
to the version heading (`## 1.2.0 - 2026-12-02 — <title>`), and the GitHub release is named `v<version> — <title>`.
A lead without one, and a release without a lead, keep the bare heading and the name `v<version>`.

## Publishing

`release.yml` runs on master, computes the version again, requires it to be the one you typed, tags the commit,
writes the GitHub release and dispatches `publish.yml` on the tag. `publish.yml` holds `contents: read` and
`id-token: write`, packs the package, checks the packed version against the tag and publishes with provenance through
npm trusted publishing. No npm token exists in the repo or its secrets.

Each package on npm names its trusted publisher: repository `jkrumm/basalt-server`, workflow file `publish.yml`, no
environment, `npm publish` allowed. npm matches the file name, so renaming `publish.yml` stops publishing until
each package's publisher is replaced.

## A new package name

npm sets a trusted publisher only on a package that exists. Once per package, a person with the npm account runs, on
a machine with a browser, in a terminal, and npm 11.15 or later:

```sh
bash scripts/npm-bootstrap.sh <package>
```

It signs in with a throwaway config, publishes an empty `0.0.0` placeholder, sets the trusted publisher and signs
out. Release within two days, or npm drops the unused publisher.

`basalt-server` asks for `basalt-config` as a peer range (`^1.1.1`), so a minor or patch of the base needs no release of
the server; a major does. Its own workspace copy is an exact released version in `devDependencies`. Neither is
`workspace:`: the publish job's pack refuses to guess one. `bunfig.toml` keeps `basalt-config` out of the seven-day
cooldown, so a release of it can be taken at once.

## When it fails

- `release.yml` red before its `tag and GitHub release` step: nothing was tagged. Fix the cause and run
  `make release` again.
- `publish.yml` red, or `release.yml` red at its last step: the tag and the GitHub release exist, npm lacks the
  version. While master has no newer releasing commit, `make release` publishes that tag again.
- A publish that fails because of the tagged code needs a `fix` commit that touches `packages/<dir>` (with its
  fragment), also when the broken file is `publish.yml` or `scripts/release-pack.sh`: no other change makes a version due. The
  next release carries it as a new version, and the failed tag stays off npm: its notes are in its GitHub release only.
