# basalt-server

What a server author needs to use this package.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({ serviceName, namespace, appEnv, gitSha, hostName, endpoint, headers })
await telemetry.shutdown() // the drain's last step; never rejects
```

- Call it once, right after parsing the environment; a refused option throws one line naming the key. `namespace` is the product; `appEnv` is `APP_ENV` (`'prod'` or `'dev'`, not `NODE_ENV`) and prod requires `gitSha`; `endpoint` is the OTLP base URL without `/v1/...`, and unset builds nothing.
- The SDK versions are this package's own: add no `@opentelemetry/sdk-*` or exporter beside it.

### A server's own span, metric or log

```ts
import { SpanStatusCode, trace } from 'basalt-server/telemetry'

await trace.getTracer('example-server').startActiveSpan('invoice.render', async (span) => {
  try { await render() } catch (e) { span.setStatus({ code: SpanStatusCode.ERROR }); throw e } finally { span.end() }
})
```

- These are the OpenTelemetry API (`trace`, `metrics`, `logs`, `context`, `propagation`); a log is `logs.getLogger(name).emit({ body })`. Without an endpoint they do nothing.
- **Create a meter (`metrics.getMeter(name).createCounter(...)`) after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good.
- Names are fixed strings: no id, URL or path in a name. Put no token, address or request body into a body or attribute: nothing redacts them.
- A dependency with `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json` at this package's version; the server still imports none of it.

## Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `basalt-config`'s `oxlint` and `oxlint-tsgolint` versions:

```json
{ "extends": ["./node_modules/basalt-server/oxlint.json"], "ignorePatterns": ["node_modules", "dist", "coverage"] }
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, `src/http/` and `test/`. The `@opentelemetry/*` ban holds in `test/` too.
- No `mock.module`: make the dependency a port with a fake.
- `no-console`, except in the logger path `**/src/index.ts` and under `scripts/`, which print to a terminal. Another logger file gets its own override with `"no-console": "off"`.

An edge folder with another name (`routes`, `api`) needs this beside `extends`; it restates the telemetry ban, because an override replaces the rule's whole list:

```json
{ "overrides": [{ "files": ["src/routes/**"], "rules": { "no-restricted-imports": ["error", { "patterns": [{ "regex": "^@opentelemetry/" }] }] } }] }
```

## Test kit

`import { freePort, manualClock, recordingFetch, startTestDatabase, until } from 'basalt-server/test'`

- `await startTestDatabase()` in `beforeAll` (60_000 ms): `database.url` is your `DATABASE_URL`, migrate it; `await database.stop()` in `afterAll`. One private cluster per `bun test` run, shared by the workers of `bun test --parallel`, a database and a non-superuser role per call. `startTestCluster()` gives a cluster of your own with a superuser URL, for server settings and restarts.
- Needs PostgreSQL 16+: `PG_BIN_DIR`, else `initdb` on `PATH`, else Homebrew's or `/usr/lib/postgresql`'s newest. Missing, the run fails: never skip around it.
- `await freePort()`. `await until(check, label, timeoutMs = 5000)` returns the first truthy value. `manualClock(start)` has `now()` and `advance(ms)`. `recordingFetch((request) => new Response())` returns `{ fetch, calls }`: inject `fetch`, never assign `globalThis.fetch`.

## Coverage

In the server's `bunfig.toml`, under `[test]`: `coverage = true`, `coverageReporter = ["text", "lcov"]`, `coverageSkipTestFiles = true`, `coverageThreshold = { lines = <floor>, functions = <floor> }`.

- Keep `text` (`lcov` alone skips the threshold on Bun 1.3.0) and write both keys: an omitted one is 0.9.
- The threshold holds for each file; a source file no test loads is missing from the report.
- First floor: each column's lowest file, rounded down to two decimals; it only rises.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health: no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
lifecycle.onDrain('listener', () => drainListener(server))
app.get('/health', () => lifecycle.health.response())
```

- A failed boot step prints `boot failed at "<name>": <message>` and exits 1. SIGTERM and SIGINT run the drain steps once, in registration order, and exit 0 (1 if a step threw); an uncaught exception or unhandled rejection does the same and exits 1.
- After 20 s (`deadlineMs`) it exits 1 naming the running step: give the supervisor 30 s.
- `/health` answers `{ status, version, reasons }`: 200 `ok` or `degraded`, 503 `draining`. It reads memory only: probe a dependency in the background and call `lifecycle.health.setReason(key, code | null)`, with a fixed code, never an error message.
- `drainListener(server, graceMs?)` waits (bounded) for requests in flight, then `stop(false)`: a probe still reads the 503 meanwhile.

## Elysia

`elysia` and `@elysia/openapi` are peers at the exact versions in `basalt-server/versions.json`: one copy of Elysia a server.

```ts
import { bearer, checkContract, parseTokens, requestSpan, sseResponse, sseSchema } from 'basalt-server/elysia'

const tokens = parseTokens(value, 'API_TOKENS') // throws naming the key, never the value
new Elysia()
  .use(requestSpan({ ignorePaths: ['/health'] })) // first
  .use(bearer({ tokens, publicPaths: ['/health'] })) // before the routes
```

- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique. Deny by default in `onRequest` (never `onTransform` or `derive`), before routing: an unknown path answers 401 with `WWW-Authenticate: Bearer` and a problem document. `caller` is the token's name.
- `requestSpan`: one server span `{METHOD} {route}` (status; Error from 500; no header, body, cookie or query); an inbound `traceparent` continues.
- `sseResponse((signal) => generator, { signal: request.signal })` yields `{ event, data, id, retry }`, sends a comment every 15 s (`heartbeatMs`), and on abort runs the generator's `finally`. Pass `signal` to what it awaits; add `server?.timeout(request, 0)`.
- `sseSchema(frame)` is that route's `200` schema: the titled frame union, typed as the stream so Eden reads a stream and not one frame. Its title goes in `checkContract`'s `contentTypes` as `text/event-stream`.
- `createFeed<T>()` is an in-process broadcast for a stream route: `feed.publish(item)` where the change is committed; in the `sseResponse` generator `const subscription = feed.subscribe(signal)`, `for await (const item of subscription.items)`, and `subscription.close()` in `finally`. A listener `FEED_BACKLOG` (100) items behind is ended, `feed.close()` ends every stream and later ones at once (a drain step), `feed.subscribers()` counts the open ones. A second replica announces only its own items.
- `optionalJson`: `parse: optionalJson` on an optional body; empty is `{}`, non-JSON 400.
- `checkContract({ app, file, title, version, auth, write })` (`auth: 'none'` for a server with no bearer guard: the document then has no `security` or `securitySchemes`; default `'bearer'`) returns what is wrong (`[]` is clean): a byte difference with the committed OpenAPI file, a route with no 2xx schema, an error answer that is no `Problem`. Call it from a test; `write: true` rewrites the file.

For a handler that takes longer than Bun's default 10-second idle timeout without sending a response, set `app.listen({ port, idleTimeout: 255 })` to allow up to 255 seconds of inactivity across the listener. To extend the timeout only for one route, call `server?.timeout(request, seconds)` before the long work starts (maximum 255 seconds).

## Doctor

`basalt-server doctor [dir] [--entry <file>]` in the server's `make check` (`bunx --no-install basalt-server doctor .`): a read-only text scan, no network, skipping `node_modules`, `dist` and dot folders. A line a finding, `file:line: rule-id: message`, then a summary. Exit 0 clean, 1 findings, 2 misuse.

Rule ids and what each one catches: `src/doctor/RULES.md`. Read it when doctor reports a finding.

A deliberate exception goes into `package.json` with its reason, which doctor prints beside the summary; an empty reason or an unknown id is a finding:

```json
{ "basaltServer": { "doctor": { "allow": { "local-telemetry": "replays stored rows with their own timestamps" } } } }
```
