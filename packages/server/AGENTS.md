# basalt-server

For a server author. Read the installed `node_modules/basalt-server/AGENTS.md`, not a checkout's, which may be ahead.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({ serviceName, namespace, appEnv, gitSha, hostName, endpoint, headers })
await telemetry.shutdown() // the drain's last step; never rejects
```

- Call it once, right after parsing the environment; a refused option throws one line naming the key. `namespace` is the product; `appEnv` is `APP_ENV` (`'prod'` or `'dev'`, not `NODE_ENV`) and prod requires `gitSha`; `endpoint` is the OTLP base URL without `/v1/...`; unset or empty builds nothing and checks nothing, so a prod image with `gitSha: 'local'` still starts. The `gitSha` rule applies once an endpoint is set.
- `headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)`: `name=value` pairs separated by commas, split at the first `=`, values percent-decoded, blank pairs skipped; a malformed entry throws `entry N: ...` without quoting a value. Do not parse the variable by hand.
- `metricLabels: { 'a.count': ['build'] }` keeps only the listed attribute keys of that instrument on export: a stray label cannot reach a series. Spans and logs are not filtered.
- The SDK versions are this package's own: add no `@opentelemetry/sdk-*` or exporter beside it.
- To replay records that already have a resource, IDs and timestamps, use `createOtlpSender({ endpoint, headers, timeoutMs, maxInFlight })` from `basalt-server/telemetry`. Call `send({ signal, encoding, body })` with serialized JSON or a protobuf `ArrayBuffer`. Count the returned `outcome`; `accepted` means HTTP 2xx, not record-level acceptance. The sender does not queue, follow redirects or retry.
- Before starting a root span on your own trace id (a job id) or asserting on spans or logs in a test, read `src/telemetry/TRACES.md`: `startRootSpan` and `recordingTelemetry` own both.

### A server's own span, metric or log

```ts
import { SpanStatusCode, trace } from 'basalt-server/telemetry'

await trace.getTracer('example-server').startActiveSpan('invoice.render', async (span) => {
  try { await render() } catch (e) { span.setStatus({ code: SpanStatusCode.ERROR }); throw e } finally { span.end() }
})
```

- These are the OpenTelemetry API (`trace`, `metrics`, `logs`, `context`, `propagation`); a log is `logs.getLogger(name).emit({ body })`. Without an endpoint they do nothing.
- **Create a meter (`metrics.getMeter(name).createCounter(...)`) after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good.
- An observable gauge exports only the attribute sets observed in its current callback; stop observing a set to end its series. An omitted series is not a zero: observe zero explicitly when a consumer needs it. No other instrument ends a series: a counter, histogram, up-down counter, observable (up-down) counter or `createGauge` repeats each attribute set until the process ends, so report a count that has to disappear or drop as an observable gauge.
- Names are fixed strings: no id, URL or path in a name. Put no token, address or request body into a body or attribute: nothing redacts by default; `spanProcessors` can scrub spans before export, not logs or metrics.
- A dependency with `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json` at this package's version; the server still imports none of it.

## Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `basalt-config`'s `oxlint` and `oxlint-tsgolint` versions:

```json
{ "extends": ["./node_modules/basalt-server/oxlint.json"], "ignorePatterns": ["node_modules", "dist", "coverage"] }
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, `src/http/` and `test/`. The `@opentelemetry/*` ban holds in `test/` too.
- No `mock.module`: make the dependency a port with a fake.
- `no-console`, except in `**/src/index.ts` and `scripts/`. Another logger file (a workspace's `src/main.ts`), or `src/**` where `console` is the logger, gets an override with `"no-console": "off"`.

An edge folder with another name (`routes`, `api`) needs this beside `extends`; it restates the telemetry ban, because an override replaces the rule's whole list:

```json
{ "overrides": [{ "files": ["src/routes/**"], "rules": { "no-restricted-imports": ["error", { "patterns": [{ "regex": "^@opentelemetry/" }] }] } }] }
```

## Test kit

`import { freePort, manualClock, recordingFetch, recordingTelemetry, runServerProcess, startServerProcess, startTestDatabase, until } from 'basalt-server/test'`

- `await startTestDatabase()` in `beforeAll` (60_000 ms): `database.url` is your `DATABASE_URL`, migrate it; `await database.stop()` in `afterAll`. One private cluster per `bun test` run, shared by its `--parallel` workers; a database and a non-superuser role per call. `startTestCluster()` gives your own cluster with a superuser URL, for settings and restarts; `halt()` and `resume()` stop and start it on its port, data kept.
- Needs PostgreSQL 16+: `PG_BIN_DIR`, else `initdb` on `PATH`, else Homebrew's or `/usr/lib/postgresql`'s newest. Missing, the run fails; never skip it.
- `await freePort()`. `await until(check, label, timeoutMs = 5000)` returns the first truthy value. `manualClock(start)` has `now()` and `advance(ms)`. `recordingFetch((request) => new Response())` returns `{ fetch, calls }`: inject `fetch`, never assign `globalThis.fetch`.
- A process smoke: `startServerProcess({ entry, env, cwd?, preload? })` runs the entry on a free port (as `PORT`, or `portVariable`), resolves once `/health` answers 2xx and gives `base`, `health()`, `output()`, `stop()` (SIGTERM, then `{ code, stdout, stderr }`) and `kill()` for `afterAll`; `runServerProcess` runs a boot that must fail to its end. `env` is the whole environment. Give the test a timeout above `timeoutMs` (30 s).

## Coverage

In the server's `bunfig.toml`, under `[test]`: `coverage = true`, `coverageReporter = ["text", "lcov"]`, `coverageSkipTestFiles = true`, `coverageThreshold = { lines = <floor>, functions = <floor> }`.

- Keep `text` (`lcov` alone skips the threshold on Bun 1.3.0) and write both keys: an omitted one is 0.9.
- The threshold holds per file; a source file no test loads is missing from the report.
- A threshold is a fraction of 1 (`0.9` is 90 %). First floor: each column's lowest percent / 100, rounded down to two decimals; it only rises. A loaded, never-called file makes it 0: list it in `coveragePathIgnorePatterns`. A miss exits 1 with no message.
- In a workspace, Bun reads only the `bunfig.toml` of the directory a suite runs in. Running from the root, omit `coverage` there and pass `--coverage`.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health: no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
lifecycle.onDrain('listener', () => drainListener(server))
app.get('/health', () => lifecycle.health.response())
```

- A failed boot step prints `boot failed at "<name>": <message>`, drains registered steps, and exits 1. Register telemetry as soon as it starts with `{ last: true }` to flush after ordinary steps even on a failed boot. Each group runs in registration order.
- SIGTERM and SIGINT exit 0 after draining (1 if a step failed). An uncaught exception or unhandled rejection drains and exits 1; a custom `console.error(line, cause)` receives the original crash value. Use `lifecycle.stop(reason, exitCode?)` instead of signaling yourself. An explicit exit code overrides failed steps, not a crash, failed boot, or the overall deadline.
- `onDrain(name, run, { timeoutMs })` logs a named timeout and continues to the next step. It does not cancel the underlying work; use it only where later steps can safely run if the timed-out work is still pending.
- After 20 s (`deadlineMs`) it exits 1 naming the running step: give the supervisor 30 s.
- `/health` answers `{ status, version, reasons }`: 200 `ok` or `degraded`, 503 `draining`. It reads memory only: probe a dependency in the background and call `lifecycle.health.setReason(key, code | null)`, with a fixed code, never an error message.
- `drainListener(server, graceMs?, boundMs?)` gives Bun up to `graceMs` (default 5 s) with admission still open, then waits up to `boundMs` (default 5 s) before forcing active connections closed. A Node HTTP server stops accepting immediately and uses only `boundMs`. Leave room in the overall deadline for later steps.

### A WebSocket server

Serve sockets from `Bun.serve`'s native `websocket` handler beside Elysia's `fetch`, not Elysia's `.ws`: on one measured fan-out its p99 was 117 ms against 138 ms, and it avoids Elysia's open `.ws` reports (#1933, #2017, #1716). Drain the sockets in their own step, before the listener:

```ts
const sockets = new Set<ServerWebSocket<unknown>>() // `open` adds, `close` deletes
lifecycle.onDrain('sockets', async () => {
  const left = await drainSockets(sockets) // close(4002), wait until empty, at most 5 s (`boundMs`)
  if (left > 0) console.log(`drain: ${left} sockets still open`)
})
lifecycle.onDrain('listener', async () => {
  await drainListener(server)
  void server.stop(true) // closes what is left
})
```

- Close code `DRAIN_CLOSE_CODE` (4002) means "server draining, reconnect elsewhere": a client reconnects after a uniform random 0 to 2 s delay, so a restart does not meet one reconnect wave. Write down any other code your protocol uses beside it.
- Write and release a socket's state (a room) in the step before `sockets`, or in your `close` handler: `drainSockets` only closes and waits, and the handler's deletion from the set is what ends the wait.
- Never await `server.stop()` unbounded: before Bun 1.4.4 its promise did not resolve after server-side closes (Bun #36223). `drainListener` bounds that wait independently of the drain deadline.

## Elysia

`elysia` and `@elysia/openapi` are optional peers at the exact versions in `basalt-server/versions.json`: one copy of Elysia a server. A server that imports only `lifecycle`, `telemetry` or `test` installs neither.

```ts
import { bearer, checkContract, parseTokens, requestSpan, sseResponse, sseSchema } from 'basalt-server/elysia'

const tokens = parseTokens(value, 'API_TOKENS') // throws naming the key, never the value
new Elysia()
  .use(requestSpan({ ignorePaths: ['/health'] })) // first
  .use(bearer({ tokens, publicPaths: ['/health'] })) // before the routes
```

- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique. Deny by default in `onRequest` (never `onTransform` or `derive`), before routing: an unknown path answers 401 with `WWW-Authenticate: Bearer` and a problem document. `caller` is the token's name.
- `requestSpan`: one server span `{METHOD} {route}` (status; Error from 500; no header, body, cookie or query); an inbound `traceparent` continues.
- Before writing a stream route (`sseResponse`, `sseSchema`, `createFeed`), read `src/elysia/STREAMS.md`.
- `optionalJson`: `parse: optionalJson` on an optional body; empty is `{}`, non-JSON 400.
- `checkContract({ app, file, title, version, auth, write })` (`auth: 'none'` for a server with no bearer guard: the document then has no `security` or `securitySchemes`; default `'bearer'`) returns what is wrong (`[]` is clean): a byte difference with the committed OpenAPI file, a route with no 2xx schema, an error answer that is no `Problem`. Call it from a test; `write: true` rewrites the file.

A handler slower than Bun's 10 s idle timeout: `app.listen({ port, idleTimeout: 255 })`, or `server?.timeout(request, seconds)` before its long work for one route (max 255 s).

## Doctor

`basalt-server doctor [dir] [--entry <file>]` in the server's `make check` (`bunx --no-install basalt-server doctor .`): a read-only text scan, no network, skipping `node_modules`, `dist` and dot folders. In a workspace, run its own bin: `apps/<name>/node_modules/.bin/basalt-server doctor apps/<name> --entry src/main.ts`. Findings print `file:line: rule-id: message`, then a summary. Exit 0 clean, 1 findings, 2 misuse.

Rule ids: `src/doctor/RULES.md`, read when doctor reports one.

A deliberate exception goes into `package.json` with its reason, which doctor prints beside the summary; an empty reason or an unknown id is a finding:

```json
{ "basaltServer": { "doctor": { "allow": { "local-telemetry": "replays stored rows with their own timestamps" } } } }
```

A string allows the rule in every file. Where only some files need it (one-shot scripts, test fixtures), name them, so the server's entry stays checked: each path is a file or a directory, relative to the checked directory, with no globs; a path that holds no scanned file is a finding.

```json
{ "basaltServer": { "doctor": { "allow": { "local-signals": { "reason": "one-shot commands that exit", "paths": ["scripts", "src/migrate.ts"] } } } } }
```
