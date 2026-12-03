# Migrating

One section per release a server has to act on, newest first. A server that runs without the packages starts at
"Adopting 1.0".

## Adopting 1.0

`basalt-server` and `basalt-config` both start at 1.0.0. A server takes them in this order, one commit per step, with
`make check` green after each.

1. **Install both, exactly pinned.** Before installing, add both packages to `minimumReleaseAgeExcludes` under `[install]`
   in the server's `bunfig.toml` (preserve any existing exclusions):

   ```toml
   [install]
   minimumReleaseAgeExcludes = ["basalt-config", "basalt-server"]
   ```

   Both are published by the owner's own pipeline, so the release-age hold need not delay their adoption. Then run
   `bun add basalt-server basalt-config --exact`. Also declare the four tools
   `basalt-config` names (oxlint, oxfmt, oxlint-tsgolint, typescript) in `devDependencies` at its versions, and run its
   pin compare in `make check` (`bun node_modules/basalt-config/src/pins.ts`).
2. **Extend by path, copy nothing.** `.oxlintrc.json`, the format keys and `tsconfig` extend the files in
   `node_modules/basalt-config`; the lint preset is `./node_modules/basalt-server/oxlint.json`. A repo that also holds
   a basalt-ui client keeps two lint lanes: the server's config extends `basalt-server/oxlint.json`, the client's extends
   basalt-ui's preset and `basalt-config/oxlint.json`. basalt-ui's preset overrides `no-restricted-imports` for
   `**/*.{ts,tsx}` and replaces the Elysia and `@opentelemetry` patterns, so the two presets do not compose in one config.
3. **Boot order.** In the entry file (`src/index.ts`) call `createLifecycle({ version })` first. Then boot in this order, each step in
   `lifecycle.boot(name, fn)`: environment, telemetry (`startTelemetry` from `basalt-server/telemetry`, called once right
   after the environment is parsed), migrations, composition, the listener, schedules. Delete the server's own
   `process.on` and `process.exit`, its own OpenTelemetry setup and its own signal handling. A module that reads the
   environment when it is imported (`export const env = parseEnv()`) loads with a dynamic `import()` inside the boot step
   that needs it, so it reads the environment only after the environment step has parsed it. A server still on Elysia 1
   cannot import `basalt-server/elysia` (it does not typecheck on Elysia 1): it keeps its own request span until its
   Elysia 2 move, and step 5 waits for that move.
4. **The drain.** Register the steps with `lifecycle.onDrain(name, fn)` in drain order: event streams, the listener
   (`drainListener(server)` from `basalt-server/lifecycle`: wait for requests in flight, then `stop`; a WebSocket server drains its sockets first with `drainSockets`, see `AGENTS.md`, Lifecycle), what composition
   opened, and `telemetry.shutdown()` last. Give the supervisor 30 s; the deadline is 20 s. `/health` answers `lifecycle.health.response()`.
5. **Elysia parts.** Replace a local bearer guard, request span or event-stream helper with `bearer`, `requestSpan` and
   `sseResponse` from `basalt-server/elysia`, and call `checkContract` from a test against the committed OpenAPI file.
6. **Lint preset.** Extend `basalt-server/oxlint.json`, run `oxlint --type-aware --deny-warnings`, and move Elysia
   imports into `src/app.ts` and `src/http/`. An edge folder with another name restates the telemetry ban in its own
   override (`packages/server/AGENTS.md`, "Lint").
7. **Test kit.** Replace a local port finder, clock, wait helper or Postgres starter with `basalt-server/test`, and a
   process smoke's own spawn with its `startServerProcess` and `runServerProcess`. It
   needs the PostgreSQL 16+ server binaries on the host.
8. **Doctor in `make check`.** `bunx --no-install basalt-server doctor .` (in a workspace, see below). A deliberate exception goes into
   `package.json` under `basaltServer.doctor.allow` with its reason.
9. **Coverage floor.** In `bunfig.toml` under `[test]` (in a workspace, see below): `coverage = true`, `coverageReporter = ["text", "lcov"]`,
   `coverageSkipTestFiles = true` and a per-file `coverageThreshold` of `lines` and `functions`. A threshold is a fraction
   of 1, not a percent: `0.9` is 90 %, while the text report prints percents. The first floor is each column's lowest file
   converted to that unit (its percent divided by 100), rounded down to two decimals, e.g. 1.449 % becomes `0.01`; it only
   rises. A file under its floor makes `bun test` exit 1 with no message, so read the lowest file's percent first.
10. **`versions.json` and the Elysia pin.** Pin `elysia` and `@elysia/openapi` to the versions in
    `basalt-server/versions.json`, in `dependencies`, as exact versions. One copy of Elysia a server; doctor fails a
    server whose pin differs.

### In a workspace

A server at `apps/<name>` of a Bun workspace takes three changes the single-package steps do not show:

- **Doctor** runs the server's own bin with its directory and entry: `apps/<name>/node_modules/.bin/basalt-server doctor apps/<name> --entry src/main.ts`. The bin lives in `apps/<name>/node_modules/.bin` and the root does not declare the package, so step 8 finds nothing at the root.
- **No-console** exempts only `**/src/index.ts`. An entry named otherwise gets its own override beside `extends` in the server's `.oxlintrc.json`: `{ "overrides": [{ "files": ["**/src/main.ts"], "rules": { "no-console": "off" } }] }`.
- **Coverage** in the root `bunfig.toml` applies to every `bun test` run there, so a suite that loads a file it never calls fails the threshold. Keep the floor in `bunfig.toml` and pass `--coverage` in the server's gate runs instead.

Run `make consumer-check REPO=<name>` in the `basalt-server` repo against a server's own gate before relying on a
release. No hostname, token or private name belongs in a server's copy of these steps.
