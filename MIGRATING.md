# Migrating

One section per release a server has to act on, newest first. A server that runs without the packages starts at
"Adopting 1.0".

## basalt-config as a peer: the release after basalt-server 1.6.0

Up to 1.6.0 `basalt-server` brought its own exact copy of `basalt-config`, so a
server on a newer one held two, and the lint preset read the older. Now `basalt-config` is a peer (`^1.1.1`) and the
preset reads the server's own copy.

- Declare `basalt-config` beside `basalt-server`, exactly pinned, at 1.1.1 or later: `bun add basalt-config --exact`
  if the server does not declare it yet.
- A server on 1.0.0 or 1.1.0 moves it in the same commit: Bun only warns `incorrect peer dependency`. Move the tools its
  pin compare then names too, and coming from 1.0.0 read "basalt-config 1.1.0: the two flags" below first.

## Doctor: the release after basalt-server 1.6.0

Doctor now names two local copies of what the package ships. Replace each in its own commit, with `make check` green:

- A local `drainListener` (rule `local-lifecycle`): `import { drainListener } from 'basalt-server/lifecycle'`, then `lifecycle.onDrain('listener', () => drainListener(server))`.
- A local `parseOtlpHeaders` (rule `local-telemetry`): `import { parseOtlpHeaders } from 'basalt-server/telemetry'`, passed as `headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)`.

An `allow` that suppresses nothing is a finding now (exit 1): delete it. `src/doctor/DOCTOR.md` has the form.

## basalt-config 1.1.1 and basalt-server 1.5.2: lint and doctor

- basalt-config 1.1.1 pins oxlint-tsgolint 7.0.2009, which adds `typescript/no-meaningless-void-operator`. It flags `void new X()`, and `no-new` flags a bare `new X()`, so no form passes both. Assign the instance to a binding the code reads: `const x = new X(); return x`.
- basalt-server 1.5.2: doctor's `local-signals` skips the files under `scripts/`. An `allow` that names only `scripts/` files suppresses nothing: delete it.

## basalt-server 1.5.0: the drain

- Register telemetry right after `startTelemetry`, last: `lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })`. A failed boot then flushes what it sent.
- Register each drain step when its resource opens, not after the whole boot: a failed boot drains what is open (`src/lifecycle/DRAIN.md`).

## basalt-server 1.4.0: the process smoke

Replace the server's own spawn of its entry for a smoke test with `startServerProcess` from `basalt-server/test` (`runServerProcess` for a boot that must fail). Step 7 of Adopting 1.0 has the details.

## basalt-server 1.2.0: headers and WebSockets

- A local parser of `OTEL_EXPORTER_OTLP_HEADERS`: replace it with `parseOtlpHeaders` (see the doctor section above).
- A server that serves WebSockets drains them in their own step, before the listener: `drainSockets(sockets)` from `basalt-server/lifecycle` closes them with 4002 and waits within a bound (`src/lifecycle/WEBSOCKETS.md`).

## basalt-server 1.1.0: the listener, the contract and streams

- A local listener drain (wait for requests in flight, then `stop`): `drainListener(server)` from `basalt-server/lifecycle`, bounded.
- A server with no bearer guard: `checkContract({ ..., auth: 'none' })`. Without it the document declares a security scheme the server does not have.
- A local event-stream feed or response schema: `createFeed` and `sseSchema` from `basalt-server/elysia` (`src/elysia/STREAMS.md`).

## No step: basalt-server 1.3.0, 1.5.1 and 1.6.0

Each adds an option a server may use, and none needs a change: `startTelemetry({ spanProcessors })` in 1.3.0 (ordered processors that scrub or enrich spans), the package's own strict-flag typecheck in 1.5.1, and the `error` field on `createOtlpSender` results in 1.6.0.

## basalt-config 1.1.0: the two flags

basalt-config 1.1.0 leaves `noPropertyAccessFromIndexSignature` and `exactOptionalPropertyTypes` out of its
`tsconfig.base.json`. A server written under 1.0.0 with both flags on keeps them: before the bump, add them to its own
`compilerOptions` in a commit of its own, with `make check` green:

```json
"compilerOptions": {
  "noPropertyAccessFromIndexSignature": true,
  "exactOptionalPropertyTypes": true
}
```

The snippet restores the 1.0.0 behaviour, so the code needs no change. Without it, the bumped server fails typecheck with
TS2322, TS2345 or TS2769 around optional properties and index reads (`process.env.X`). A server that never had both
flags on skips this step.

## Adopting 1.0

`basalt-server` and `basalt-config` both start at 1.0.0. A server takes them in this order, one commit per step, with
`make check` green after each. Steps 3 and 4 are one commit.

This file describes the newest source, which can be ahead of the release you installed. What your version holds is in
`node_modules/basalt-server/AGENTS.md`: read that one, not a checkout of this repo.

1. **Install both, exactly pinned.** Before installing, add both packages to `minimumReleaseAgeExcludes` under `[install]`
   in the server's `bunfig.toml` (preserve any existing exclusions):

   ```toml
   [install]
   minimumReleaseAgeExcludes = ["basalt-config", "basalt-server"]
   ```

   Both are published by the owner's own pipeline, so the release-age hold need not delay their adoption. Then run
   `bun add basalt-server basalt-config --exact`. Also declare the four tools
   `basalt-config` names (oxlint, oxfmt, oxlint-tsgolint, typescript) in `devDependencies` at its versions, and run its
   pin compare in `make check` (`bun node_modules/basalt-config/src/pins.ts`). A dead-code gate fails an installed
   package that nothing imports yet (`basalt-server` is first imported in step 3): there, commit steps 1 to 4 together.
2. **Extend by path, copy nothing.** `.oxlintrc.json`, the format keys and `tsconfig` extend the files in
   `node_modules/basalt-config`; the lint preset is `./node_modules/basalt-server/oxlint.json`. A repo that also holds
   a basalt-ui client keeps two lint configs: the server's, beside its `package.json`, extends
   `basalt-server/oxlint.json`; the client's extends basalt-ui's preset (3.0's presets include `basalt-config`'s). One
   config that extends both loads (basalt-ui 3.0 sets no `no-restricted-imports`), but the server's rules then reach the client's files and ban Eden
   (`@elysiajs/eden`) and `console` there.
3. **Boot order** (one commit with step 4: `createLifecycle` takes SIGTERM and SIGINT as soon as it is called, so this
   step alone leaves a commit without your drain). In the entry file (`src/index.ts`) call
   `createLifecycle({ version })` first. Then boot in this order, each step in
   `lifecycle.boot(name, fn)`: environment, telemetry (`startTelemetry` from `basalt-server/telemetry`, called once right
   after the environment is parsed), migrations, composition, the listener, schedules. Delete the server's own
   OpenTelemetry setup. A module that reads the environment when it is imported (`export const env = parseEnv()`) loads
   with a dynamic `import()` inside the boot step that needs it, so it reads the environment only after the environment
   step has parsed it. A server still on Elysia 1 cannot import
   `basalt-server/elysia` (it does not typecheck on Elysia 1): it keeps its own request span until its Elysia 2 move, and
   step 5 waits for that move.
4. **The drain.** Register the steps with `lifecycle.onDrain(name, fn)` in drain order: event streams, the listener
   (`drainListener(server)` from `basalt-server/lifecycle`: wait for requests in flight, then `stop`; a WebSocket server drains its sockets first with `drainSockets`, see `AGENTS.md`, Lifecycle), what composition
   opened, and `telemetry.shutdown()` last. Give the supervisor 30 s; the deadline is 20 s. `/health` answers `lifecycle.health.response()`.
   With the steps registered, delete the server's own `process.on`, `process.exit` and signal handling.
5. **Elysia parts.** Replace a local bearer guard, request span or event-stream helper with `bearer`, `requestSpan` and
   `sseResponse` from `basalt-server/elysia`, and call `checkContract` from a test against the committed OpenAPI file.
6. **Lint preset.** Extend `basalt-server/oxlint.json`, run `oxlint --type-aware --deny-warnings`, and move Elysia
   imports into `src/app.ts` and `src/http/`. An edge folder with another name restates the telemetry ban in its own
   override (the package's `AGENTS.md`, "Lint").
   The preset's `no-console` exempts only `**/src/index.ts` and `scripts/`. That stays: where a server's logger is
   `console` itself (each line stamped and exported), turn the rule off for its source beside `extends`:
   `{ "overrides": [{ "files": ["src/**"], "rules": { "no-console": "off" } }] }`.
7. **Test kit.** Replace a local port finder, clock, wait helper or Postgres starter with `basalt-server/test`, and a
   process smoke's own spawn with its `startServerProcess` and `runServerProcess`. It
   needs the PostgreSQL 16+ server binaries on the host. With `basalt-server` 1.4.0 or earlier, `tsc` also needs
   `ES2023` in `lib` here (`test-kit/postgres.ts` calls `toSorted`).
8. **Doctor in `make check`.** `bunx --no-install basalt-server doctor .` (in a workspace, see below). A deliberate exception goes into
   `package.json` under `basaltServer.doctor.allow` with its reason, and with `paths` when only some files need it (`packages/server/AGENTS.md`, "Doctor").
9. **Coverage floor.** In `bunfig.toml` under `[test]` (in a workspace, see below): `coverage = true`, `coverageReporter = ["text", "lcov"]`,
   `coverageSkipTestFiles = true` and a per-file `coverageThreshold` of `lines` and `functions`. A threshold is a fraction
   of 1, not a percent: `0.9` is 90 %, while the text report prints percents. The first floor is each column's lowest file
   converted to that unit (its percent divided by 100), rounded down to two decimals, e.g. 1.449 % becomes `0.01`; it only
   rises. A file under its floor makes `bun test` exit 1 with no message, so read the lowest file's percent first.
   An existing server often has a file that tests load and never call, which puts the first floor at `0.0`; it then holds
   nothing, and Bun has no total floor. List such files in `coveragePathIgnorePatterns`, each with a comment, take the floor
   from the rest, and drop an entry once a test reaches its file.
   A floor judges one run. With split test tiers, a file only one tier calls reads low in the others: give each tier a
   floor (a config file per tier with its own `[test]` block, `bun --config=bunfig.server.toml test`), or write each
   tier's `lcov.info` to its own `--coverage-dir` and have your gate merge them and check the floor (Bun does neither).
10. **`versions.json` and the Elysia pin.** Pin `elysia` and `@elysia/openapi` to the versions in
    `basalt-server/versions.json`, in `dependencies`, as exact versions. One copy of Elysia a server; doctor fails a
    server whose pin differs.

### In a workspace

A server at `apps/<name>` of a Bun workspace takes three changes the single-package steps do not show:

- **Doctor** runs the server's own bin with its directory and entry: `apps/<name>/node_modules/.bin/basalt-server doctor apps/<name> --entry src/main.ts`. The bin lives in `apps/<name>/node_modules/.bin` and the root does not declare the package, so step 8 finds nothing at the root.
- **No-console** exempts only `**/src/index.ts`. An entry named otherwise gets its own override beside `extends` in the server's `.oxlintrc.json`: `{ "overrides": [{ "files": ["**/src/main.ts"], "rules": { "no-console": "off" } }] }`.
- **Coverage**: Bun reads the `bunfig.toml` of the directory a suite runs in, not one above it. A gate that runs
  `bun run --cwd apps/<name> test` never reads a root floor: put step 9's keys, `coverage = true` included, in
  `apps/<name>/bunfig.toml`. A gate that runs the suite from the root keeps the floor in the root `bunfig.toml` without
  `coverage = true` (it would reach every suite there) and passes `--coverage` in the server's runs.

Run `make consumer-check REPO=<name>` in the `basalt-server` repo against a server's own gate before relying on a
release; a server in a directory with its own `bun.lock` adds `PKG=<dir>` and, to skip the rest of the gate,
`TARGET=<make target>`. No hostname, token or private name belongs in a server's copy of these steps.
