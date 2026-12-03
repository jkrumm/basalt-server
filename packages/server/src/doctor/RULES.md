# Doctor rule ids

What each finding of `basalt-server doctor` means. The command, its output and the `allow` exception are in `packages/server/AGENTS.md` (Doctor).

| Rule id | Finding |
|-|-|
| `local-telemetry` | an `@opentelemetry/*` import, or a `fetch` to `/v1/traces`, `/v1/logs`, `/v1/metrics` |
| `local-signals` | `process.on`, `process.once` or `process.addListener` of SIGTERM, SIGINT, uncaughtException, unhandledRejection, or of an event named by a variable; `process.exit` |
| `local-test-helper` | an own `freePort`, `until`, `manualClock`, `fakeClock`; a spawn of `initdb` or `pg_ctl` |
| `local-plugin` | `@elysiajs/bearer` or `@elysiajs/opentelemetry` as a dependency |
| `pin` | a package of `versions.json` at another version, or as a range |
| `bootstrap-telemetry`, `bootstrap-lifecycle` | the entry file (`src/index.ts`) and what it imports lack `startTelemetry` from `basalt-server/telemetry`, or any import of `basalt-server/lifecycle` |
