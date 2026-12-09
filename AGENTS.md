# basalt-server

One public repo for two npm packages and the app that proves them:

| Path | What |
|-|-|
| `packages/basalt-config` | `basalt-config`: oxlint base, format keys, tsconfig base, exact tool versions |
| `packages/server` | `basalt-server`: telemetry bootstrap, lifecycle and health, test kit, Elysia plugins, backend lint preset |
| `apps/reference` | the reference server, first consumer of both packages |

Status: both packages release with `make release`; `basalt-server` is published as 1.0.0 (`MIGRATING.md` has the order a server adopts it in). `apps/reference` is a notes server on Elysia 2 and
Postgres with an outbox and a delivery job, the pattern the packages will be cut from. `basalt-server` exports
`./effect`, `./effect/db`, `./effect/libpq`, `./elysia`, `./lifecycle`, `./telemetry`, `./test`, `./test/effect`, `./test/node`, `./tokens`, `./versions.json`, `./oxlint.json` and `./oxlint-effect.json`, and the bin `basalt-server doctor`; its root export is a placeholder. The reference app is deployed (below).

## Commands

| Command | What |
|-|-|
| `make check` | the whole gate: frozen install, format, lint, types, doctor on `apps/reference`, pin compare, public scan, openapi.json compare, node test kit bundle compare, tests with coverage, pack test, fragment gate, changie fragment parse |
| `make fmt` | format every file |
| `make spec` | rewrite `apps/reference/openapi.json` from the routes; `make check` fails while it differs |
| `make node-kit` | rewrite `packages/server/src/test-kit/node.mjs`, the committed bundle behind `basalt-server/test/node` (Node runs no TypeScript under `node_modules`), after a change to `cluster.ts` or `port.ts` |
| `make image` | build the reference app's Docker image and start it once; CI runs it after `check` |
| `make test` | `bun test` with coverage, the files in 2 workers (`TEST_WORKERS`) and a 30 s default timeout (`TEST_TIMEOUT_MS`; bunfig has no key for it); JUnit into `$FACTORY_JUNIT_DIR` when it is set. A test writes only into a temporary directory of its own |
| `make pack-test` | pack both packages, install the tarballs outside the workspace, import every `exports` subpath, find every `bin` target and run the installed `basalt-server doctor` |
| `make check-fragment` | the fragment gate's own test, then the gate against `origin/master` |
| `make consumer-check REPO=<name> [PKG=<dir>] [TARGET=<target>]` | pack both packages and run a server's own gate (`make check`) against them |
| `make release-dry PKG=<package>` | preview a release from `origin/master`: last tag, next version, bump, notes; changes nothing |
| `make release PKG=<package>` | cut it: confirm the version, publish from CI, wait for npm; how it works and fails in `docs/release.md` |

## Consumer check

Run `make consumer-check` before a release, and on a change to a preset, a tool pin or an export. `REPO` is a directory
name under `$HOME/SourceRoot`; `PKG` is the directory of the `package.json` that gets the dependencies (default the root,
a workspace server passes its package directory). A `PKG` with its own `bun.lock` is installed there, and a run at a
root without workspaces whose install cannot reach such a package is refused. `TARGET` (default `check`) is the server's make target to run:
where `check` also builds apps or browsers the packages never reach, name the target that covers `PKG`, because a full
gate costs minutes and over 1 GiB. It runs in a scratch worktree of the commit `origin/HEAD` names as last fetched (else
the local `master` or `main`), so the server's checkout is neither read nor changed. A server lagging a basalt-config tool pin is aligned to the tree's in the scratch copy. A red result is a finding about the
packages or the server. Each package is packed at the exact version the server pins it to (a range keeps its own), which
is what a consumer's peer check compares.
It is a dev-host command: no part of `make check` or CI, and a gate that needs a secret or a service needs a host that has it.

## Layout

- `packages/basalt-config` is named like its package: `basalt-server`'s presets extend `../basalt-config/oxlint.json`, which
  has to resolve beside the package both here and under a consumer's `node_modules`.
- Only `apps/reference` extends `basalt-server/oxlint.json` and `oxlint-effect.json`: the packages themselves import `@opentelemetry/*`.
  Its fixtures in `packages/server/test/oxlint/` also run in the pack test.
- A package ships TypeScript source from `src`; its tests sit in `test/`, outside `files`. The config files of
  `basalt-config` sit at its package root, because oxlint reads paths and ignores `exports` (`docs/spikes/s3.md`).
- `apps/reference/README.md` is the map of the server's layout, its sources and its test shapes. A test that starts
  a database or a process of the server is named `*.server.test.ts`; the database comes from `basalt-server/test`, which
  needs the PostgreSQL 16+ server binaries and starts its own cluster (`packages/server/AGENTS.md`, "Test kit").
- A reference app route takes Elysia `t` or Effect schemas, one response schema per status it answers, and answers errors as
  problem documents (`http/problem.ts`); a changed route goes into the same commit as `make spec`.
  `packages/server/versions.json` names the one Elysia release (and `@elysia/*` release) the peers, the dev pins and the
  reference app take; a test holds them equal, so a candidate moves in one commit. Eden is imported
  in tests only.
- In the reference app `src/http` is Elysia, `src/services` Effect, `src/core` neither (the `basalt-server/oxlint-effect.json` preset, `apps/reference/oxlint.effect.json`, `test/lint.test.ts`);
  only `index.ts` reads `process.env`. A dependency is a service with its fake in `services/fakes.ts`: no mocking calls.
  pg-boss is imported only in `services/jobs.ts`; a change to `Jobs` goes into `test/support/jobs-contract.ts`, which
  the fake and pg-boss both run. Tests never reach a real mail gateway.
- A new subpath goes into `exports` and must be covered by `files`; the pack test fails otherwise, and refuses a `*` pattern.
- The compiler flags live in `packages/basalt-config/tsconfig.base.json`; the root `tsconfig.base.json` extends it with this repo's
  `lib` and `types`, and the root `tsconfig.json` extends that: a new source folder goes into its `include`.
  A server compiles the shipped source under its own flags: `tsconfig.es2022.json` and `tsconfig.strict.json` check `packages/server/src`.
- The coverage floor in `bunfig.toml` is per file and only rises; `packages/server/src/test-kit/COVERAGE.md` says how it is measured.
- `.github/workflows/check.yml` is the reusable workflow other repos call, and `ci` is its own caller, with the full history the fragment gate needs.

## Changing the base

- The base is `packages/basalt-config/{oxlint,oxfmt,tsconfig.base}.json`; the root `.oxlintrc.json`, `oxfmt.config.ts` and
  `tsconfig.base.json` extend them by relative path and hold only what this repo adds.
- The oxlint base takes only what backends and frontends share, nothing at warning level. A new rule goes into the
  count table of `packages/basalt-config/README.md`; `packages/basalt-config/test/presets.test.ts` holds what a consumer receives.
- A tool version changes in `packages/basalt-config/package.json` (`toolPins`, never `peerDependencies`: a production install would carry the tools), the root `devDependencies` and the
  README together: an exact version at least seven days old (`npm view <pkg> time`) whose peer ranges agree. The pin
  compare in `make check` fails when the first two differ. A `toolPins` move releases as a patch whatever its commit type (`docs/release.md`), and its commit adds the changie fragment.
- The public scan (`scripts/public-scan.ts`) knows shapes only; never give it a list of names. Its tests join their
  red values from parts, so the test file scans clean.

## Deploy

Every merge to `master` deploys the reference app; a package version goes out only on a decision. It is the first server
to run each new Elysia candidate, and a candidate stays seven days there before any other server takes it.

| Command | What |
|-|-|
| `make deploy` | release `origin/master`, switch to it, wait up to 60 s for `/health` to report it, else go back and exit 1; with no earlier healthy release the service is unloaded. It restarts a process only once it is as old as launchd's minimum runtime, so a deploy right after another waits instead of closing the port |
| `DRY_RUN=1 make deploy` | print the plan, change nothing |
| `make verify` | read-only: loaded, healthy on the deployed sha, `/notes` refuses a request without a token |
| `make version` | the deployed commit sha |
| `make logs` | the last lines of both log files |

It runs under launchd (label `com.jkrumm.basalt-reference`, loopback port 7741) from `~/.basalt-reference`:
`releases/<sha>` (a clean export with its own frozen install, the last three kept), the `current` symlink and the
`deployed-sha` file, written only after a healthy answer. The plist is installed by the host's setup, not by this repo;
`make deploy` loads it the first time. `scripts/launch.sh` takes the version from the release directory's name and
reads `API_TOKEN` through `secrets-run` from `~/.basalt-reference/env.tpl`, a host file, because no tracked file may
name a secret; a missing token or database ends in one line and exit 78. A migration is not
undone by going back to an earlier release, so it must still work with the release before it.

## Release notes

A `feat` or `fix` commit under `packages/basalt-config` or `packages/server` adds one sentence for a user of the package, in the same commit, one fragment per package it touches:

`bunx changie new --projects <basalt-config|basalt-server> --kind <Added|Changed|Fixed|Removed|Security> --body "<sentence>" --interactive=false`

A commit with no user-visible effect carries the trailer `Changelog: none`. A minor or major also needs one to three sentences in `.changes/unreleased/<package>.lead.md`. There is no `CHANGELOG.md`: the GitHub releases are the changelog.

## Judging a signal from a server

A signal from a server (`factory signal file --repo basalt-server`) gets one of three replies, checked in this order:

- Friction in a package (a wrong doctor finding, a misleading `MIGRATING.md` step, a bad default, a broken export) is fixed here, whatever the count.
- The package takes a part when two servers wrote it, the reference app uses it, and one named server adopts it in that release (skill `backend-standard`, procedure D). Until it ships, the consumer keeps its copy.
- Anything else stays in the consumer: close the Issue `--outcome dropped --reason "<why>"`, so its lead reads the reason.

An accepted ask becomes a row in this repo's plan folder `docs/plan/` and a release using `factory plan new basalt-server/<plan> --template library-release`. The release notes name the adopter rows it unblocks; each adopter's plan waits for the release with `after_needs: shipped`.

## Rules

- **Pull requests only.** One pull request per Issue, merged once CI is green on its head. Commits are conventional.
- **`make check` is the whole gate.** CI runs it, then `make image`, which needs Docker and so stays out of `check`.
- **A part enters a package when two servers already wrote it,** the reference app uses it, and one named server adopts it in that release.
- **Nothing is scaffolded or synced into a consumer.** A consumer imports, extends by path, or calls.
- **Every dependency is pinned exactly.** A new version waits seven days before it is taken. The one range is the
  `basalt-config` peer of `basalt-server`: an exact one would nest a second base beside the consumer's.
- **A change a user of a package can notice adds one changie fragment in the same commit.** No release text is derived from commit subjects.
- **Publishing runs in CI only**, through `make release`. No token lives in the repo, and `publish.yml` keeps its name (npm trusts that file).
- **This repo is public.** No hostname, address, token, user name or private repo name in any file.
