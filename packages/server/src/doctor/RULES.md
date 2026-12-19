# Doctor rule ids

What each finding of `basalt-server doctor` means. The command, its output and the `allow` exception are in `DOCTOR.md` beside this file.

| Rule id | Finding |
|-|-|
| `local-telemetry` | an `@opentelemetry/*` import, a `fetch` to `/v1/traces`, `/v1/logs`, `/v1/metrics`, or an own `parseOtlpHeaders`. A body that is already encoded (a browser's, a replay) goes through `createOtlpSender` |
| `local-signals` | `process.on`, `process.once` or `process.addListener` of SIGTERM, SIGINT, uncaughtException, unhandledRejection, or of an event named by a variable; `process.exit`, except as an `exit: (code) => process.exit(…)` property on one line, which is createLifecycle's option (the scan does not check which object holds it). Neither is checked under the checked directory's `scripts/` except the entry file: a one-shot script that exits has no lifecycle to drain. |
| `local-lifecycle` | an own `drainListener`: import it from `basalt-server/lifecycle` |
| `local-test-helper` | an own `freePort`, `until`, `manualClock`, `fakeClock`; a spawn of `initdb` or `pg_ctl` |
| `effect-logging` | a file outside `test/` and `*.test.*` imports `tracingLayer` from `basalt-server/effect/tracing`, and no such file imports `loggingLayer` from it: `Effect.log` stays on the console. Where an error message may hold data, pass `dropLogErrorMessages` to `startTelemetry` too. Reported at the line of the `tracingLayer` import; tests are not read |
| `local-request-span` | a span started with kind SERVER of your own: `kind: SpanKind.SERVER` or a kind table `server: SpanKind.SERVER`. `requestSpan` from `basalt-server/elysia` starts it before the handler. A comparison (`span.kind === SpanKind.SERVER`) is no finding; test files are not read. The case to allow is a request Elysia never routes: a WebSocket upgrade answered in `Bun.serve`'s `fetch` before the app. There, `withSpan(name, { kind: SpanKind.SERVER }, …)` around the upgrade is the span, and the allow names that file by `paths`, with its reason (`open` inherits the span's context, since Bun calls it inside `upgrade`) |
| `local-logger` | a severity table of your own: a level name mapped to a `SeverityNumber` (`info: SeverityNumber.INFO`), or a `SeverityNumber` passed beside its text (`SeverityNumber.INFO, 'INFO'`). `createLog` from `basalt-server/telemetry` writes the console line and the record. A single record emit (`severityNumber: SeverityNumber.ERROR`) is no finding; test files are not read |
| `local-plugin` | `@elysiajs/bearer` or `@elysiajs/opentelemetry` as a dependency |
| `pin` | a package of `versions.json` at another version, or as a range; for a server that declares `effect`, also any `@effect/*` package (except `@effect/tsgo`) at another version than `effect` |
| `effect-preset` | for a server that declares `effect`: no oxlint config (`.oxlintrc.json`, `oxlint*.json`) extends `basalt-server/oxlint-effect.json`, or none a preset of `@effect/tsgo/oxlint-presets/` |
| `effect-layout` | a folder of `basaltServer.layout` (default `src/http`, `src/services`, `src/core`) that does not exist (the default `src/core` may be missing, and `core: []` or `core: ""` says a server has none: its core lives in another package), or a services or core folder other than the default that no oxlint config names |
| `config-direct` | an oxlint config of the checked folder (`.oxlintrc*.json`, `oxlint*.json`) whose `extends` chain reaches a preset of `basalt-server`, while that folder's `package.json` declares no `basalt-config` in `dependencies`, `devDependencies` or `peerDependencies`. The preset reads `../basalt-config/oxlint.json`, so `bun lint` fails on "Failed to load config" without it; a workspace root's `basalt-config` does not count. Reported at `package.json:1` |
| `effect-tools` | `@effect/tsgo`, `oxlint` and `oxlint-tsgolint` that are not one set of `effect-tools.json`; the first set holds the oxlint of `basalt-config`'s `toolPins`, and a test keeps it so |
| `bootstrap-telemetry`, `bootstrap-lifecycle` | the entry file (`src/index.ts`, or the one `basaltServer.entry` or `--entry` names) and what it imports lack `startTelemetry` from `basalt-server/telemetry`, or any import of `basalt-server/lifecycle` |
| `strict` | a flag of `basaltServer.strict` (`FLAGS.md`) that is declared and not in effect, under `true` any flag not in effect, an unknown id or another value |
| `allow` | an `allow` in `package.json` with no rule id or no reason, a path that holds no scanned file, or an allow (or a path) that suppressed no finding |

The scan reads text, line by line, comments aside. So:

- Code inside a string literal (a child script or fixture in a template string) counts. Allow the rule for that file by `paths`.
- The `fetch` finding of `local-telemetry` sees only a literal `/v1/traces`, `/v1/logs` or `/v1/metrics` on the `fetch` line. A path built from parts (`\`${endpoint}/v1/${signal}\``), passed to a helper or on another line reports clean.