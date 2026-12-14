# Doctor rule ids

What each finding of `basalt-server doctor` means. The command, its output and the `allow` exception are in `DOCTOR.md` beside this file.

| Rule id | Finding |
|-|-|
| `local-telemetry` | an `@opentelemetry/*` import, a `fetch` to `/v1/traces`, `/v1/logs`, `/v1/metrics`, or an own `parseOtlpHeaders`. A body that is already encoded (a browser's, a replay) goes through `createOtlpSender` |
| `local-signals` | `process.on`, `process.once` or `process.addListener` of SIGTERM, SIGINT, uncaughtException, unhandledRejection, or of an event named by a variable; `process.exit`, except as an `exit: (code) => process.exit(…)` property on one line, which is createLifecycle's option (the scan does not check which object holds it). Neither is checked under the checked directory's `scripts/` except the entry file: a one-shot script that exits has no lifecycle to drain. |
| `local-lifecycle` | an own `drainListener`: import it from `basalt-server/lifecycle` |
| `local-test-helper` | an own `freePort`, `until`, `manualClock`, `fakeClock`; a spawn of `initdb` or `pg_ctl` |
| `local-plugin` | `@elysiajs/bearer` or `@elysiajs/opentelemetry` as a dependency |
| `pin` | a package of `versions.json` at another version, or as a range; for a server that declares `effect`, also any `@effect/*` package (except `@effect/tsgo`) at another version than `effect` |
| `effect-preset` | for a server that declares `effect`: no oxlint config (`.oxlintrc.json`, `oxlint*.json`) extends `basalt-server/oxlint-effect.json`, or none a preset of `@effect/tsgo/oxlint-presets/` |
| `effect-layout` | a folder of `basaltServer.layout` (default `src/http`, `src/services`, `src/core`) that does not exist (the default `src/core` may be missing, and `core: []` or `core: ""` says a server has none: its core lives in another package), or a services or core folder other than the default that no oxlint config names |
| `effect-tools` | `@effect/tsgo`, `oxlint` and `oxlint-tsgolint` that are not one set of `effect-tools.json`; a set holds the oxlint and oxlint-tsgolint of `basalt-config`'s `toolPins`, and a test keeps it so |
| `bootstrap-telemetry`, `bootstrap-lifecycle` | the entry file (`src/index.ts`, or the one `basaltServer.entry` or `--entry` names) and what it imports lack `startTelemetry` from `basalt-server/telemetry`, or any import of `basalt-server/lifecycle` |
| `strict` | a flag of `basaltServer.strict` (`FLAGS.md`) that is declared and not in effect, under `true` any flag not in effect, an unknown id or another value |
| `allow` | an `allow` in `package.json` with no rule id or no reason, a path that holds no scanned file, or an allow (or a path) that suppressed no finding |

The scan reads text, line by line, comments aside. So:

- Code inside a string literal (a child script or fixture in a template string) counts. Allow the rule for that file by `paths`.
- The `fetch` finding of `local-telemetry` sees only a literal `/v1/traces`, `/v1/logs` or `/v1/metrics` on the `fetch` line. A path built from parts (`\`${endpoint}/v1/${signal}\``), passed to a helper or on another line reports clean.