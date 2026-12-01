# basalt-server

What a server author needs to use this package.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({
  serviceName: 'example-server', // service.name
  namespace: 'example', // service.namespace, the product
  appEnv: env.appEnv, // APP_ENV: 'prod' or 'dev', not NODE_ENV
  gitSha: env.gitSha, // prod requires a commit sha; service.version is its first 7
  hostName: env.hostLabel, // host.name; '' leaves it unset
  endpoint: env.otlpEndpoint, // OTLP base URL without /v1/...; unset builds nothing
  headers: env.otlpHeaders,
})
await telemetry.shutdown() // the drain's last step: under 2 s, never rejects
```

- Call it once, right after parsing the environment. A refused option throws one line that names the key.
- It sends traces, logs and metrics (OTLP/HTTP protobuf, batched) and the gauge `process.uptime` once a minute (`metricIntervalMs`).
- It registers the global tracer, logger and meter providers, the W3C `traceparent` propagator and the async context manager.
- A failed export writes one stderr line (`telemetry: traces export failed: HTTP 401`), at most one a signal in ten minutes, and one when it works again. `shutdown()` says so when it gives up on the flush.
- No instrumentation is automatic: nothing that patches imports runs on Bun.
- The SDK versions are this package's own: add no `@opentelemetry/sdk-*` or exporter beside it.

### A server's own span, metric or log

```ts
import { logs, metrics, SeverityNumber, SpanStatusCode, trace } from 'basalt-server/telemetry'

const tracer = trace.getTracer('example-server')
await tracer.startActiveSpan('invoice.render', async (span) => {
  try {
    await render()
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
})

const logger = logs.getLogger('example-server')
logger.emit({ severityNumber: SeverityNumber.INFO, body: 'invoice.sent', attributes: { count: 3 } })

// in composition, after startTelemetry
const sent = metrics.getMeter('example-server').createCounter('invoice.sent')
sent.add(1, { outcome: 'ok' })
```

- These are the OpenTelemetry API: `trace`, `metrics`, `logs`, `context`, `propagation`, `SpanKind`, `SpanStatusCode`, `SeverityNumber` and the types `Attributes`, `Context`, `Counter`, `Histogram`, `Logger`, `Meter`, `ObservableGauge`, `Span`, `Tracer`, `UpDownCounter`. Without an endpoint they do nothing.
- **Create a meter and its instruments after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good. A tracer or logger taken earlier works.
- Register nothing yourself (`setGlobal*`): `startTelemetry` did.
- Names are fixed strings; ids, URLs and paths go into no name. Put no token, address or request body into a body or attribute: nothing redacts them.
- A dependency that has `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json`, at the version this package pins; the server still imports none of it.

## Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `oxlint` and `oxlint-tsgolint` at the versions of `basalt-config`:

```json
{
  "extends": ["./node_modules/basalt-server/oxlint.json"],
  "ignorePatterns": ["node_modules", "dist", "coverage"]
}
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts` and under `src/http/`.
- No `@opentelemetry/*` import: a server records its own span, metric or log through `basalt-server/telemetry` (above), with no disable comment.
- No `mock.module`: make the dependency a port and pass a fake.
- `no-console`, except in the logger path `**/src/index.ts`. Another logger file gets its own override with `"no-console": "off"`.

An edge folder with another name (`routes`, `modules`, `api`) needs this beside `extends`. It restates the telemetry ban, because an override replaces the rule's whole list:

```json
{
  "overrides": [
    {
      "files": ["src/routes/**"],
      "rules": {
        "no-restricted-imports": ["error", { "patterns": [{ "regex": "^@opentelemetry/" }] }]
      }
    }
  ]
}
```

## Test kit

```ts
import { freePort, manualClock, recordingFetch, startTestDatabase, until } from 'basalt-server/test'

const database = await startTestDatabase() // in beforeAll, with a 60_000 ms timeout
database.url // an empty database: your DATABASE_URL; migrate it yourself
await database.stop() // in afterAll
```

- One private cluster per `bun test` run, a database and a non-superuser role per call. It is removed when the run ends.
- `startTestCluster()` is a cluster of your own with a superuser URL: for transaction ids or snapshots, server settings, untrusted extensions, fixed role names, a restart or signalling backends.
- Needs PostgreSQL 16 or newer: `PG_BIN_DIR`, else the `initdb` on `PATH`, else the newest of Homebrew's or `/usr/lib/postgresql`'s. A first match of an older version fails. Without it the run fails; do not skip around it.
- Name a test file that starts a database or a process `*.server.test.ts`.
- `await freePort()`: free at the moment of the call. A server you start yourself does better with port 0.
- `await until(check, label, timeoutMs = 5000)` returns the first truthy value; use it instead of a sleep.
- `manualClock(start)`: `now()` and `advance(ms)`, for your clock port.
- `recordingFetch((request) => new Response())` gives `{ fetch, calls }` (method, url, headers, body). Inject `fetch`; never assign `globalThis.fetch`.

## Coverage

Bun measures coverage itself. In the server's `bunfig.toml`:

```toml
[test]
coverage = true
coverageReporter = ["text", "lcov"]
coverageThreshold = { lines = <floor>, functions = <floor> }
```

- Keep `text`: it names the file under the floor, and with `lcov` alone Bun 1.3.0 skips the threshold (1.4.2 and 1.4.5 apply it).
- Write both keys. An omitted one is 0.9, and a table with only misspelled keys enforces nothing.
- The threshold holds for each file, not for the `All files` row, which is the plain mean of the files.
- First floor: run `bun test` with the Bun that `packageManager` pins (releases count lines differently), take the lowest file of each column and round down to two decimals. Write your own measure, not another repo's.
- The floor only rises: after adding tests, raise it to the new lowest file.
- Known limit: a source file that no test loads is missing from the report, so the floor does not see it.
- `coverageSkipTestFiles = true` leaves test files out of the figures.
- The report for tools is `coverage/lcov.info`. The `check.yml` workflow of the `basalt-server` repo uploads it as the artifact `coverage-lcov`, kept 7 days.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health. Add no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file, once
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
// one call each for telemetry, migration, composition, listen, jobs; the names are yours
lifecycle.onDrain('listener', stopListener) // then jobs, database, telemetry flush
app.get('/health', () => lifecycle.health.response()) // public, no token
```

- A failed boot step prints `boot failed at "<name>": <message>` and exits 1. A signal during boot does not wait for the step in flight.
- SIGTERM and SIGINT run the drain steps once, in registration order, and exit 0; 1 if a step threw. An uncaught exception or unhandled rejection does the same and exits 1.
- After 20 s (`deadlineMs`) it exits 1 and names the running step. Give the supervisor 30 s of grace.
- `/health` answers `{ status, version, reasons }`: 200 `ok` or `degraded`, 503 `draining`. It reads memory only: probe a dependency in the background and call `lifecycle.health.setReason(key, code | null)`. A reason is a fixed code, never an error message: the answer is public.
- `server.stop(false)` closes the listener at once. For probes to read the 503, first wait (bounded) for the requests in flight.
- Tests inject `process`, `exit`, `timers`, `clock`, `console`; route tests need only `createHealth`.
