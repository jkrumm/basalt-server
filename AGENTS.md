# basalt-server

One public repo for two npm packages and the app that proves them:

| Path | What |
|-|-|
| `packages/basalt-config` | `basalt-config`: oxlint base, format keys, tsconfig base, exact tool versions, release tool, path gate, public scan, Apple slot wrapper, Mac release tool, Swift standard, Rust standard |
| `packages/server` | `basalt-server`: telemetry bootstrap, lifecycle and health, test kit, Elysia plugins, backend lint preset |
| `apps/reference` | the reference server, first consumer of both packages |

Status: both packages release with `make release`; `basalt-server` is published on npm (`MIGRATING.md` has the order a server adopts it in). `apps/reference` is the example service: a notes server on Elysia 2 and Postgres that uses every part, under the faults the servers met. `basalt-server`'s subpaths are the
exports map of `packages/server/package.json` (its root export is a placeholder); its bin is `basalt-server` (`init`, `doctor`). The reference app is deployed (below).

## Commands

`make help` prints the one line of each target that has a `##` comment. These carry a warning that line lacks:

| Command | What |
|-|-|
| `make check` | the whole gate, as CI runs it. Its test step takes its own test slot, so run it as is: a `factory slot run` around it holds a slot for every other step too |
| `make spec` | `make check` fails while `apps/reference/openapi.json` differs from the routes |
| `make node-kit` | rewrites `packages/server/src/test-kit/node.mjs`, the committed bundle behind `basalt-server/test/node` (Node runs no TypeScript under `node_modules`), after a change to `cluster.ts` or `port.ts` |
| `make test` | the files that spawn a lint or a second test run alone first (`SOLO_TESTS`, for memory), then the other files in 1 worker (`TEST_WORKERS`), with a 30 s default timeout (`TEST_TIMEOUT_MS`; bunfig has no key for it); JUnit into `$FACTORY_JUNIT_DIR` when it is set. A test writes only into a temporary directory of its own |
| `make image` | needs Docker; CI runs it after `check` |
| `make release PKG=<package>` | how it works and fails: `docs/release.md` |

## The template

Before changing anything under `packages/server/template/` or `src/init/`, read `docs/template.md`: the `.tpl` files, the placeholders, the pins and the gate.

## Consumer check

Run `make consumer-check REPO=<name>` before a release, and on a change to a preset, a tool pin or an export. Its arguments, what it aligns and what a red result means: the header of `scripts/consumer-check.ts`. It is no part of `make check` or CI.

## Layout

- `packages/basalt-config` is named like its package: `basalt-server`'s presets extend `../basalt-config/oxlint.json`, which
  has to resolve beside the package both here and under a consumer's `node_modules`.
- Only `apps/reference` extends the package's lint presets (`basalt-server/oxlint-strict.json` over `oxlint.json`, and `oxlint-effect.json`) here: the packages themselves import `@opentelemetry/*`.
  Its fixtures in `packages/server/test/oxlint/` also run in the pack test.
- A package ships TypeScript source from `src`; its tests sit in `test/`, outside `files`. The config files of
  `basalt-config` sit at its package root, because oxlint reads paths and ignores `exports` (`docs/spikes/s3.md`).
- `apps/reference/README.md` is the map of the server's layout, its sources and its test shapes. A test that starts
  a database or a process of the server is named `*.server.test.ts`; the database comes from `basalt-server/test`, which
  needs the PostgreSQL 16+ server binaries and starts its own cluster (`packages/server/AGENTS.md`, "Test kit").
- A reference app route takes Elysia `t` or Effect schemas, one response schema per status it answers, and answers errors as
  problem documents (`http/problem.ts`); a changed route goes into the same commit as `make spec`.
  `packages/server/versions.json` names the one Elysia release (and `@elysia/*` release) the peers, the dev pins and the
  reference app take; a test holds them equal, so a candidate moves in one commit. A bump edits that file and both
  manifests: a test fixture reads it (or `effect-tools.json` for the lint tools) and a doc points at it, never at a number. Eden is imported
  in tests only.
- In the reference app `src/http` is Elysia, `src/services` Effect, `src/core` neither (the `basalt-server/oxlint-effect.json` preset, `apps/reference/oxlint.effect.json`, `test/lint.test.ts`);
  only `index.ts` reads `process.env`. A dependency is a service with its fake in `services/fakes.ts`: no mocking calls.
  pg-boss is imported only in `services/jobs.ts`; a change to `Jobs` goes into `test/support/jobs-contract.ts`, which
  the fake and pg-boss both run. Tests never reach a real mail gateway.
- `apps/reference/docs/example.md` lists each export with its file and test; `scripts/example-parts.ts` fails an export the app does not import. A new export goes into the page in the same commit.
- A new subpath goes into `exports` and must be covered by `files`; the pack test fails otherwise, and refuses a `*` pattern.
- The compiler flags live in `packages/basalt-config/tsconfig.base.json`; the root `tsconfig.base.json` extends it with this repo's
  `lib` and `types`, and the root `tsconfig.json` extends that: a new source folder goes into its `include`.
  A server compiles the shipped source under its own flags: `tsconfig.es2022.json` and `tsconfig.strict.json` check `packages/server/src`.
- The coverage floor in `bunfig.toml` is per file and only rises; `packages/server/src/test-kit/COVERAGE.md` says how it is measured.
- `.github/workflows/check.yml` is the reusable workflow other repos call (inputs and caller examples: `docs/check-workflow.md`), and `ci` is its own caller, with the full history the fragment gate needs.

## Changing the base

- The base is `packages/basalt-config/{oxlint,oxfmt,tsconfig.base}.json`; the root `.oxlintrc.json`, `oxfmt.config.ts` and
  `tsconfig.base.json` extend them by relative path and hold only what this repo adds.
- The oxlint base takes only what backends and frontends share, nothing at warning level. A new rule goes into the
  count table of `packages/basalt-config/README.md`; `packages/basalt-config/test/presets.test.ts` holds what a consumer receives.
- A tool version changes in `packages/basalt-config/package.json` (`toolPins`, never `peerDependencies`: a production install would carry the tools), the root `devDependencies` and the
  README together: an exact version at least seven days old (`npm view <pkg> time`) whose peer ranges agree. The pin
  compare in `make check` fails when the first two differ. A `toolPins` move releases as a patch whatever its commit type (`docs/release.md`), and its commit adds the changie fragment.
- The public scan (`packages/basalt-config/src/public-scan.ts`, run here through `scripts/public-scan.ts`) knows shapes only; never give it a list of names. Its tests join their
  red values from parts, so the test file scans clean.
- `packages/basalt-config/rust/` is the Rust base; `src/rust/cli.ts` judges a new key by presence unless ruled.
- The Swift base is `packages/basalt-config/swift/`; an own rule there gets good and bad samples in `test/swift.test.ts`, which
  the pinned SwiftLint also reads once `basalt-swift-standard tool swiftlint` has cached it. CI only tries the patterns.

## Deploy

Every merge to `master` deploys the reference app; a package version goes out only on a decision. It is the first server
to run each new Elysia candidate, and a candidate stays seven days there before any other server takes it.

| Command | What |
|-|-|
| `make deploy` | release `origin/master`, switch to it, wait up to 60 s for `/health` to report it, else go back and exit 1; with no earlier healthy release the service is unloaded. It restarts a process only once it is as old as launchd's minimum runtime, so a deploy right after another waits instead of closing the port |
| `DRY_RUN=1 make deploy` | print the plan, change nothing |
| `make verify` | read-only: loaded, healthy on the deployed sha, `/notes` refuses a request without a token, and with an OTLP endpoint set, telemetry from the deployed sha |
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

A commit under `packages/basalt-config` or `packages/server` that releases (`feat`, `fix`, `perf`, `revert`, git's `Revert "..."`, a `!` on any type, a `BREAKING CHANGE` footer) adds one sentence for a user of the package, in the same commit, one fragment per package it touches:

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
- **Release and check tooling enters `basalt-config`** when two repos wrote it and a third repo adopts it, without a use in the reference app.
- **Nothing is synced into a consumer.** A consumer imports, extends by path, or calls. The one scaffold is `basalt-server init`, run once for a new server; an existing server is never re-templated.
- **Every dependency is pinned exactly.** A new version waits seven days before it is taken. The one range is the
  `basalt-config` peer of `basalt-server`: an exact one would nest a second base beside the consumer's.
- **A change a user of a package can notice adds one changie fragment in the same commit.** No release text is derived from commit subjects.
- **Publishing runs in CI only**, through `make release`. No token lives in the repo, and `publish.yml` keeps its name (npm trusts that file).
- **This repo is public.** No hostname, address, token, user name or private repo name in any file.
