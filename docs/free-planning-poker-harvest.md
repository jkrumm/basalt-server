# What free-planning-poker v9 learned, and where it went

Harvested in Issue 4398 (2026-12-03). The sources are commits on free-planning-poker's master; nothing there was changed from here. Each pattern was
judged against what this repository is: two published packages and the reference app that proves them, where a part enters a
package only when two servers already wrote it, and nothing is scaffolded or synced into a consumer (`AGENTS.md`, Rules).

Verdicts: **adopted** (here), **shipped** (a package or the reusable `check.yml`), **repo standards** (the estate's
`repo-standards` skill in dotfiles carries it), **rejected**.

## Patterns taken from free-planning-poker

| Pattern | fpp commit | Verdict | Reason | Carried by |
|-|-|-|-|-|
| Unit test files in 4 parallel workers | `7a62ebd` | adopted | The test step was 105 to 119 s of a 115 to 130 s gate; with `--parallel=4` it is 36 to 38 s with the same 358 tests, the same per-file coverage floor and one shared Postgres cluster (the test kit already keys its cluster on the parent of a worker). Before and after below. | this change (`make test`, `TEST_WORKERS`) |
| One 30 s timeout for the test tier | `12f183a` | adopted | Tests that spawn git, Bun or oxlint ran past bun's 5 s default under load. It is a flag: `[test] timeout` in `bunfig.toml` is ignored by Bun 1.4.2 (checked with a 1 s test and a 200 ms key). Tests that need longer keep their own timeout. | this change (`TEST_TIMEOUT_MS`) |
| JUnit switch named after the step | the `JUNIT` macro in fpp's `Makefile` | adopted | This repo's macro wrote `unit.xml` only; fpp's takes the step name. Taking fpp's form removes the drift; the file is the same `unit.xml` (358 test cases checked). | this change (`Makefile`) |
| Slot macro `slot = $(if $(shell command -v factory …),factory slot run --name …)` | `5cae19a`, `7a62ebd` | repo standards | Identical in both repos. It is three lines a Makefile cannot take from a package: `make` parses the file before `bun install` has put `node_modules` in place, so an `include` from a package is empty on a first run. | dotfiles Issue 4424 |
| `check-fast` held to a 60 s budget inside one slot | `5cae19a` | rejected | This repo has no tiers (`make check` is the only gate, about 50 s of work after the change) and `budgets.fast` is the owner's setting, absent here. `factory project schema` (Budgets, Slots) already carries the lesson: slot the whole gate where a budget exists. The one heavy step, the tests, is slotted and measured per name (`test`, p50 96 s before). | none |
| The end-to-end suite natively, without Docker | `995fc0f`, `b283094` | rejected | There is no end-to-end suite here. The reference server's tests already run natively on a private cluster from `basalt-server/test`, and `make image` stays the one Docker step (CI only). The flow runs the other way: fpp's `e2e/suite/postgres.ts` and `@fpp/test-kit/postgres` repeat what `startTestCluster()` does, which is part of fpp's row `v9-api-basalt-server`. | none |
| Playwright browser cached in CI | `6b8d0c0`, `1db6995` | repo standards | No browser runs in this repo, and `bun install` is 1 s of a 91 s CI command. Nothing that calls `check.yml` installs a browser either (fpp's `ci.yml` does not call it), so a cache input there would be speculative. The pattern is general (key on the tool version, install on a miss, no `--with-deps`; it saved a 6 min 40 s apt step). | dotfiles Issue 4424 |
| A patch release refused while a release lead is pending | `7041f9c` | rejected | Already here, and finer: `refusalFor` in `packages/basalt-config/src/release/release-plan.ts` refuses a patch whose package lead was added or changed since its last tag, per package; `packages/basalt-config/test/release/release-plan.test.ts` holds it. | none |
| Release notes written from changie fragments | `1dd4cd8` | repo standards | Here already, in another shape: fpp's release-it commits `.changes/<version>.md` and `CHANGELOG.md` back (its site reads them); this repo commits nothing back, batches the fragments since the package's last tag in a scratch directory, and has one lead per package. Two release models, so no shared script. | dotfiles Issue 4423 |
| Every pending fragment parsed in `make check` | `1beedd9` | rejected | Already here: the `changie fragments parse` step, once per package. | none |
| `scripts/check-fragment.sh` and its test | `1dd4cd8` | repo standards | Stays per repo. fpp's copy is a table of product paths; this one is a table of `directory=project`, and adds the unowned-fragment check a second version line needs. The algorithm is 70 lines of git, run from a script, so shipping it would add a public surface to `basalt-config` (lint, format, tsconfig, tool pins) for a gate whose inputs are each repo's own paths. The drift is the finding: fpp's copy lacks `--no-renames`. | fpp Issue 4420 (fix), dotfiles Issue 4423 (names the variants) |
| `scripts/release-notes.ts` | `1dd4cd8`, `7041f9c` | repo standards | Stays per repo, for the release-model reason above. | dotfiles Issue 4423 |

**Not shipped.** Nothing was shipped for consumers: no pattern passed both tests this repo sets (two repos wrote it, and it
is code a consumer imports, extends or calls). So no `MIGRATING.md` entry, and no switch Issue in free-planning-poker.
The one exception that would qualify later is `scripts/public-scan.ts`: when a second repo carries a copy (Issue 4422), it
is a candidate for `basalt-config`.

## Measured: `make check` before and after

Dev host, 12 cores, load average 10 to 20 from other leads, Bun 1.4.2, 358 tests in 45 files, coverage on.

| | Before | After |
|-|-|-|
| `bun test` (the test step) | 105 s, 105 s, 119 s | 38 s, 36 s, 37 s |
| The rest of `make check` | about 10 s | about 12 s |
| `make check` without slot wait | about 115 s | about 49 s |
| Coverage, all files (functions / lines) | 100.00 / 99.66 | 100.00 / 99.67 to 99.68 |
| Peak memory of the test step (sum of resident sets, sampled) | 331 MiB | 715 MiB; the factory's ledger shows 486 MiB for the repo over a window that holds a parallel run, under `budgets.peak` 640 MiB |
| CI `ci / check` command (`make check` and `make image`), hosted runner | 88 to 91 s | 42 s (the pull request run of this change; the job 1 min against 1 min 40 s) |

`TEST_WORKERS` went to 2 on 2026-12-08: with the larger suite, 4 workers went over `budgets.peak` (`Makefile`). Since 2026-12-11 the memory-heavy files run alone first (`SOLO_TESTS`). Since 2026-12-23 it is 1 locally, for the same budget.

`make check` in a factory session also waits for a test slot: one run took 359 s in the test step, 322 s of it queued behind
other leads. That wait is the host's, not the gate's, and is left out of the rows above.

## What this repository does better, and what fpp should take

| Practice here | fpp's gate | Verdict | Issue |
|-|-|-|-|
| Per-file coverage floor that only rises (`bunfig.toml`, `scripts/coverage-gate.test.ts`) | none | fpp takes it | free-planning-poker Issue 4421 |
| Public scan, shapes only (`scripts/public-scan.ts`) | none, and the repo is public | fpp takes it | free-planning-poker Issue 4422 |
| Fragment gate: `--no-renames` and a test for a pruned and re-added fragment | the flag is missing | fpp takes it | free-planning-poker Issue 4420 |
| Pack test (`scripts/pack-test.ts`) | n/a: every fpp package is private; its published artefact is an image, whose modes and size `make v9-image-perms` and `v9-size` already check | not filed | none |
| Consumer check (`make consumer-check`) | n/a: it proves a package against a server; fpp is that server | not filed. fpp is a target of it once `v9-api-basalt-server` lands | none |
| `basalt-server doctor`, pin compare, `openapi.json` compare | the pin compare is already in; doctor and the contract come with `v9-api-basalt-server` | not filed | none |
| Frozen install as the first step of `make check` | CI installs frozen; a local gate does not | not filed: one line, and the lockfile drift shows in CI | none |
| Reusable `check.yml` (runner guard, per-ref concurrency, lcov artifact) | fpp's `ci.yml` has lanes of its own; its concurrency group is already the same | not filed | none |
