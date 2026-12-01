# basalt-server

What a server author needs to use this package.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({
  serviceName: 'example-server',
  namespace: 'example', // the product
  appEnv: env.appEnv, // APP_ENV: 'prod' or 'dev', not NODE_ENV
  gitSha: env.gitSha, // prod requires a commit sha
  hostName: env.hostLabel, // '' leaves it unset
  endpoint: env.otlpEndpoint, // OTLP base URL without /v1/...; unset builds nothing
  headers: env.otlpHeaders,
})
await telemetry.shutdown() // the drain's last step: under 2 s, never rejects
```

- Call it once, right after parsing the environment. A refused option throws one line that names the key.
- It sends traces, logs, metrics and the gauge `process.uptime` (OTLP/HTTP protobuf, batched) and registers the global providers, the W3C `traceparent` propagator and the async context manager.
- A failed export writes one stderr line (`telemetry: traces export failed: HTTP 401`), at most one a signal in ten minutes.
- Nothing instruments itself: no import patching runs on Bun.
- The SDK versions are this package's own: add no `@opentelemetry/sdk-*` or exporter beside it.

### A server's own span, metric or log

```ts
import { metrics, SpanStatusCode, trace } from 'basalt-server/telemetry'

await trace.getTracer('example-server').startActiveSpan('invoice.render', async (span) => {
  try {
    await render()
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
})
// after startTelemetry: metrics.getMeter('example-server').createCounter('invoice.sent').add(1)
```

- These are the OpenTelemetry API (`trace`, `metrics`, `logs`, `context`, `propagation`, the enums and the types). A log is `logs.getLogger(name).emit({ body })`. Without an endpoint they do nothing.
- **Create a meter and its instruments after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good. A tracer or logger taken earlier works.
- Names are fixed strings; ids, URLs and paths go into no name. Put no token, address or request body into a body or attribute: nothing redacts them.
- A dependency that has `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json`, at the version this package pins; the server still imports none of it.

## Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with the `oxlint` and `oxlint-tsgolint` versions of `basalt-config`:

```json
{
  "extends": ["./node_modules/basalt-server/oxlint.json"],
  "ignorePatterns": ["node_modules", "dist", "coverage"]
}
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, under `src/http/`, and in `test/` (Eden callers, `sse()` probes). The telemetry ban holds in `test/` too.
- No `@opentelemetry/*` import: record through `basalt-server/telemetry` (above).
- No `mock.module`: make the dependency a port with a fake.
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

const database = await startTestDatabase() // in beforeAll, 60_000 ms: database.url is your DATABASE_URL, migrate it
await database.stop() // in afterAll
```

- One private cluster per `bun test` run, a database and a non-superuser role per call; removed when the run ends. `startTestCluster()` is a cluster of your own with a superuser URL, for server settings and restarts.
- Needs PostgreSQL 16+: `PG_BIN_DIR`, else `initdb` on `PATH`, else the newest of Homebrew's or `/usr/lib/postgresql`'s. Missing, the run fails: never skip around it.
- `await freePort()`. `await until(check, label, timeoutMs = 5000)` returns the first truthy value, in place of a sleep. `manualClock(start)` has `now()` and `advance(ms)`. `recordingFetch((request) => new Response())` returns `{ fetch, calls }` (method, url, headers, body): inject `fetch`, never assign `globalThis.fetch`.

## Coverage

In the server's `bunfig.toml`:

```toml
[test]
coverage = true
coverageReporter = ["text", "lcov"]
coverageSkipTestFiles = true
coverageThreshold = { lines = <floor>, functions = <floor> }
```

- Keep `text` (it names the file under the floor; `lcov` alone skips the threshold on Bun 1.3.0) and write both keys: an omitted one is 0.9.
- The threshold holds for each file, not for `All files`. A source file no test loads is missing from the report.
- First floor: the lowest file of each column under the Bun `packageManager` pins, rounded down to two decimals. It only rises.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health. Add no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file, once
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
// one call each for telemetry, migration, composition, listen; the names are yours
lifecycle.onDrain('listener', stopListener) // then jobs, database, telemetry flush
app.get('/health', () => lifecycle.health.response()) // public, no token
```

- A failed boot step prints `boot failed at "<name>": <message>` and exits 1.
- SIGTERM and SIGINT run the drain steps once, in registration order, and exit 0; 1 if a step threw. An uncaught exception or unhandled rejection does the same and exits 1.
- After 20 s (`deadlineMs`) it exits 1 and names the running step. Give the supervisor 30 s.
- `/health` answers `{ status, version, reasons }`: 200 `ok` or `degraded`, 503 `draining`. It reads memory only: probe a dependency in the background and call `lifecycle.health.setReason(key, code | null)`. A reason is a fixed code, never an error message: the answer is public.
- `server.stop(false)` closes the listener at once: wait (bounded) for requests in flight first, or probes never read the 503.

## Elysia

`elysia` and `@elysia/openapi` are peers at the exact versions in `basalt-server/versions.json`: one copy of Elysia a server.

```ts
import { bearer, checkContract, parseTokens, requestSpan, sseResponse } from 'basalt-server/elysia'

const tokens = parseTokens(value, 'API_TOKENS') // boot: throws naming the key, never the value
new Elysia()
  .use(requestSpan({ ignorePaths: ['/health'] })) // first, before any hook that answers
  .use(bearer({ tokens, publicPaths: ['/health'] })) // before the routes
```

- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique. Deny by default in `onRequest`, before routing and validation: an unknown path answers 401, with `WWW-Authenticate: Bearer` and a problem document. Never in `onTransform` or `derive`. `caller` is the token's name.
- `requestSpan`: one server span `{METHOD} {route}` with method, route, status; Error from 500; no header, body, cookie or query; an inbound `traceparent` continues.
- `sseResponse((signal) => generator, { signal: request.signal })` yields `{ event, data, id, retry }`, sends a comment every 15 s (`heartbeatMs`), and on abort runs the generator's `finally`. Pass `signal` to what it awaits; add `server?.timeout(request, 0)`.
- `checkContract({ app, file, title, version, write })` returns what is wrong (`[]` is clean): a byte difference with the committed OpenAPI file, a route with no 2xx schema, an error answer that is no `Problem`. Call it from a plain test; one script passes `write: true`.
