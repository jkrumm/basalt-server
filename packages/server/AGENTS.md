# basalt-server

Read the installed `node_modules/basalt-server/AGENTS.md`, not a checkout's (may be ahead).

## A new server

`bunx basalt-server init <dir> --name <name>` writes the smallest strict server into an empty directory: then `bun install` and `make check`. The copy's `AGENTS.md` says what to replace.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({ serviceName, namespace, appEnv, gitSha, hostName, endpoint, headers })
await telemetry.shutdown() // the drain's last step; never rejects
```

- Call it once, after parsing the environment; a refused option throws one line naming the key. `namespace` is the product; `appEnv` is `APP_ENV` (`'prod'` or `'dev'`, not `NODE_ENV`) and prod requires `gitSha`; `endpoint` is the OTLP base URL without `/v1/...`; unset or empty builds and checks nothing.
- `headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)`: `name=value` pairs separated by commas, values percent-decoded; a malformed entry throws, never quoting a value.
- A failed export is one stderr line per signal in ten minutes; a trace or metric one also sends a WARN record (`src/telemetry/SIGNALS.md`).
- `metricLabels: { 'a.count': ['build'] }` keeps only those attribute keys of that instrument. Scrub spans and logs with `spanProcessors` and `logRecordProcessors` (`src/telemetry/SIGNALS.md`); `logRecordProcessors: [dropLogErrorMessages]` drops error messages.
- Declare every `@opentelemetry/*` of `versions.json`; import none.
- Before sending records that are already encoded (relaying a browser's OTLP body, replaying stored rows), read `src/telemetry/SENDER.md`: `createOtlpSender` owns the send, so write no `fetch` to the collector.
- Before starting a root span on your own trace id (a job id) or asserting on spans, logs or metrics in a test, read `src/telemetry/TRACES.md`.
- Before adding a span, metric or log line (`createLog`) of its own, read `src/telemetry/SIGNALS.md`: `withSpan`, the package's metric names, meter timing, series that end.

## Lint

Before writing or changing a `.oxlintrc.json`, a lint rule or the preset, read `src/lint/LINT.md`.

An edge folder with another name (`routes`, `api`) needs this beside `extends`; it restates the telemetry ban, because an override replaces the rule's whole list:

```json
{ "overrides": [{ "files": ["src/routes/**"], "rules": { "no-restricted-imports": ["error", { "patterns": [{ "regex": "^@opentelemetry/" }] }] } }] }
```

## Test kit

`import { freePort, manualClock, recordingFetch, recordingTelemetry, runServerProcess, startServerProcess, startTestDatabase, until } from 'basalt-server/test'`

- `await startTestDatabase({ template: { key, prepare } })` in `beforeAll` (60_000 ms): `prepare(url)` migrates once a run, each call gets a copy (`TestTemplate` in `src/test-kit/postgres.ts`); `database.url` is your `DATABASE_URL`; `await database.stop()` in `afterAll`. A database and a non-superuser role per call. `startTestCluster()` gives your own, with a superuser URL, for settings and restarts (`halt()`, `resume()`).
- A Node process takes `freePort` and `startTestCluster` from `basalt-server/test/node`; `cluster.stopSync()` is for `process.on('exit', …)`.
- Needs PostgreSQL 16+ (`PG_BIN_DIR`, `PATH`, Homebrew, `/usr/lib/postgresql`); missing, the run fails: never skip.
- SQLite: `openSqlite(path)` of `basalt-server/sqlite`, `openSqlite(path, { readonly: true })` for a file another process owns (never created); in a test `startTestSqlite({ migrationsFolder })` of `basalt-server/test/sqlite`.
- `await until(check, label, timeoutMs = 5000)` returns the first truthy value. `recordingFetch((request) => new Response())` returns `{ fetch, calls }`: inject `fetch`, never assign `globalThis.fetch`.
- Before a process smoke (`startServerProcess`, `runServerProcess`), read `src/test-kit/PROCESS.md`.

Before setting a `bunfig.toml` coverage gate, read `src/test-kit/COVERAGE.md`.

## Child processes

Run git or a CLI with `runProcess(argv, { timeoutMs })` of `basalt-server/process`; `timeoutMs` is a hang guard, not an agent's budget.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health: no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
lifecycle.onDrain('listener', () => drainListener(server))
app.use(healthRoutes(lifecycle.health))
```

- Your `parseEnv` calls `parseEnv(schema, source)` of `basalt-server/env` (any Standard Schema): empty is unset, one line names each wrong variable; keep values out of schema messages.
- Before a boot step, a drain step, `/health` or a shutdown, read `src/lifecycle/DRAIN.md`: signals, exit codes, timeouts and the listener.
- Before serving a WebSocket, read `src/lifecycle/WEBSOCKETS.md`: the native handler, the socket drain, close code 4002.
- A job without Effect is `startJob` of `basalt-server/job` (interval, cron line or delay function): `lifecycle.onDrain('job <name>', job.stop)`; its signals are in `src/telemetry/SIGNALS.md`.

## Elysia

`elysia` and `@elysia/openapi` are optional peers, exact in `basalt-server/versions.json`: one copy a server.

```ts
import { bearer, checkContract, healthRoutes, requestSpan, sseResponse, sseSchema } from 'basalt-server/elysia'
import { parseTokens } from 'basalt-server/tokens'

const tokens = parseTokens(value, 'API_TOKENS') // throws naming the key, never the value
new Elysia()
  .use(requestSpan({ ignorePaths: ['/health'] })) // first
  .use(bearer({ tokens, publicPaths: ['/health'] })) // before the routes
```

- `parseTokens`, `matchToken` and `NamedToken` also come from `basalt-server/tokens`, which imports no Elysia, for a server on an older one.
- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique; deny by default in `onRequest` (never `onTransform` or `derive`), before routing: an unknown path is a 401 with a problem document. Before wiring a signed cookie session (`authenticate`), a SPA shell (`guardedPrefixes`) or `onCaller`, read `src/elysia/BEARER.md`.
- `requestSpan`: one server span `{METHOD} {route}` (`{METHOD} /*` for a guard's 401 or 403; `error.type` on a 5xx: the name of a thrown error, else the status code; no message, header, body, cookie or query); an inbound `traceparent` continues; on a public door set `ignoreRemoteUnsampled: true`. `shouldTrace(request)` leaves a request out; `attributes(request)` adds your values, never the client's.
- Before writing a stream route (`sseResponse`, `sseSchema`, `createFeed`) or a handler slower than Bun's 10 s idle timeout, read `src/elysia/STREAMS.md`.
- Without Effect, answer errors with `.onError(({ error }) => problemFromError(error, report))`; with it, `createErrorProblem`. A 422 for a body carries `fieldErrors`.
- `optionalJson` as `parse` on an optional body: empty is `{}`, non-JSON 400.
- `checkContract({ app, file, title, version, auth, write })` (`auth: 'none'` for a server with no bearer guard; default `'bearer'`) returns what is wrong (`[]` is clean): a byte difference with the committed file, a route with no 2xx schema (a 2xx in `detail.responses` counts if no `response`), an error answer that is no `Problem`. `write: true` rewrites it.

## Effect

Effect owns every I/O of a server and Elysia is the edge. Before writing or moving service code, a layer, a job (`jobLayer`), a route's runner or an `HttpClient`, read `src/effect/EFFECT.md`.

- Effect spans and logs reach the collector only through the layers of `basalt-server/effect/tracing` (`tracingLayer`, `loggingLayer`, `providerTracingLayer`, `underActiveSpan`).
- Agent, LLM and Hermes runs never get `Effect.timeout`: only an idle watchdog stops them.

## Doctor

Before running `basalt-server doctor`, setting `basaltServer.strict` or answering a finding, read `src/doctor/DOCTOR.md`; rule ids: `RULES.md`, strict flags: `FLAGS.md`, beside it.
