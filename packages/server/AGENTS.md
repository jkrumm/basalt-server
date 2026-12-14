# basalt-server

Read the installed `node_modules/basalt-server/AGENTS.md`, not a checkout's, which may be ahead.

## A new server

`bunx basalt-server init <dir> --name <name>` writes the smallest strict server into an empty directory: then `bun install` and `make check`. The copy's `AGENTS.md` says what to replace.

## Telemetry

```ts
import { startTelemetry } from 'basalt-server/telemetry'

const telemetry = startTelemetry({ serviceName, namespace, appEnv, gitSha, hostName, endpoint, headers })
await telemetry.shutdown() // the drain's last step; never rejects
```

- Call it once, right after parsing the environment; a refused option throws one line naming the key. `namespace` is the product; `appEnv` is `APP_ENV` (`'prod'` or `'dev'`, not `NODE_ENV`) and prod requires `gitSha`; `endpoint` is the OTLP base URL without `/v1/...`; unset or empty builds and checks nothing.
- `headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)`: `name=value` pairs separated by commas, values percent-decoded; a malformed entry throws without quoting a value.
- `metricLabels: { 'a.count': ['build'] }` keeps only those attribute keys of that instrument on export. Spans and logs are not filtered: scrub them with `spanProcessors` and `logRecordProcessors` (`src/telemetry/SIGNALS.md`).
- Declare every `@opentelemetry/*` of `versions.json` (`test` loads them too); import none.
- Before sending records that are already encoded (relaying a browser's OTLP body, replaying stored rows), read `src/telemetry/SENDER.md`: `createOtlpSender` owns the send, so write no `fetch` to the collector.
- Before starting a root span on your own trace id (a job id) or asserting on spans, logs or metrics in a test, read `src/telemetry/TRACES.md`.
- Before adding a span, metric or log of its own, read `src/telemetry/SIGNALS.md`: `withSpan`, the package's metric names, meter timing, series that end.

## Lint

Before writing or changing a `.oxlintrc.json`, a lint rule or the preset, read `src/lint/LINT.md`.

An edge folder with another name (`routes`, `api`) needs this beside `extends`; it restates the telemetry ban, because an override replaces the rule's whole list:

```json
{ "overrides": [{ "files": ["src/routes/**"], "rules": { "no-restricted-imports": ["error", { "patterns": [{ "regex": "^@opentelemetry/" }] }] } }] }
```

## Test kit

`import { freePort, manualClock, recordingFetch, recordingTelemetry, runServerProcess, startServerProcess, startTestDatabase, until } from 'basalt-server/test'`

- `await startTestDatabase()` in `beforeAll` (60_000 ms): migrate `database.url`, your `DATABASE_URL`; `await database.stop()` in `afterAll`. One private cluster per `bun test` run, shared by `--parallel` workers; a database and a non-superuser role per call. `startTestCluster()` gives your own, with a superuser URL, for settings and restarts (`halt()`, `resume()`).
- A Node process (Playwright) takes `freePort` and `startTestCluster` from `basalt-server/test/node`; `cluster.stopSync()` is for `process.on('exit', …)`.
- Needs PostgreSQL 16+ (`PG_BIN_DIR`, `PATH`, Homebrew, `/usr/lib/postgresql`); missing, the run fails: never skip it.
- SQLite: `openSqlite(path)` of `basalt-server/sqlite`, `openSqlite(path, { readonly: true })` for a file another process owns (never created); in a test `startTestSqlite({ migrationsFolder })` of `basalt-server/test/sqlite`.
- `await until(check, label, timeoutMs = 5000)` gives the first truthy value. `recordingFetch((request) => new Response())` returns `{ fetch, calls }`: inject `fetch`, never assign `globalThis.fetch`.
- A process smoke: `startServerProcess({ entry, env, cwd?, preload?, healthPath? })` runs the entry on a free port (as `PORT`, or `portVariable`), resolves once `healthPath` (default `/health`) answers 2xx and gives `base`, `health()`, `output()`, `stop()` (SIGTERM, then `{ code, stdout, stderr }`), `kill()` for `afterAll`; `runServerProcess` runs a failing boot to its end. `env` is the whole environment. Give the test a timeout above `timeoutMs` (30 s).

Before setting a `bunfig.toml` coverage gate, read `src/test-kit/COVERAGE.md`.

## Child processes

Run git or a CLI with `runProcess(argv, { timeoutMs })` of `basalt-server/process`; `timeoutMs` is a hang guard, not an agent's budget.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health: no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
lifecycle.onDrain('listener', () => drainListener(server))
app.get('/health', () => lifecycle.health.response())
```

- Your `parseEnv` calls `parseEnv(schema, source)` of `basalt-server/env` (any Standard Schema): empty is unset, one line names each wrong variable. Keep values out of schema messages.
- Before a boot step, a drain step, `/health` or a shutdown, read `src/lifecycle/DRAIN.md`: signals, exit codes, timeouts and the listener.
- Before serving a WebSocket, read `src/lifecycle/WEBSOCKETS.md`: the native handler, the socket drain, close code 4002.

## Elysia

`elysia` and `@elysia/openapi` are optional peers, exact in `basalt-server/versions.json`: one copy a server.

```ts
import { bearer, checkContract, requestSpan, sseResponse, sseSchema } from 'basalt-server/elysia'
import { parseTokens } from 'basalt-server/tokens'

const tokens = parseTokens(value, 'API_TOKENS') // throws naming the key, never the value
new Elysia()
  .use(requestSpan({ ignorePaths: ['/health'] })) // first
  .use(bearer({ tokens, publicPaths: ['/health'] })) // before the routes
```

- `parseTokens`, `matchToken` and `NamedToken` also come from `basalt-server/tokens`, which imports no Elysia, for a server on an older one.
- `bearer`: `name:token` pairs, tokens 32 characters or more, names unique. Deny by default in `onRequest` (never `onTransform` or `derive`), before routing: an unknown path is a 401 with `WWW-Authenticate: Bearer` and a problem document. `caller` (the token's name) is in context only after validation: to name every accepted request, a 422 too, pass `onCaller({ caller, request })`, called in `onRequest` inside `requestSpan`'s span.
- A second door (a cookie session) is `bearer`'s `authenticate(request)`, not a guard of your own: the caller's name or `undefined`, asked without a valid token on a path that is not public. Synchronous, headers only (never the body); signature, session store and the same-origin check are yours. `tokens: []` is allowed with it.
- A server that also serves what anyone may load (an SPA shell) sets `guardedPrefixes: ['/api']`: `/api` and `/api/...` stay denied by default and every route outside is public, with no name and no `authenticate` call. Never open a shell through `authenticate`.
- `requestSpan`: one server span `{METHOD} {route}` (status, `error.type` on a thrown 5xx; no message, header, body, cookie or query); an inbound `traceparent` continues; on a public door set `ignoreRemoteUnsampled: true`. `shouldTrace(request)` leaves a request out (a path prefix); `attributes(request)` adds your values, never the client's.
- Before writing a stream route (`sseResponse`, `sseSchema`, `createFeed`), read `src/elysia/STREAMS.md`.
- Without Effect, answer errors with `.onError(({ error }) => problemFromError(error, report))`; with it, `createErrorProblem`.
- `optionalJson`: `parse: optionalJson` on an optional body; empty is `{}`, non-JSON 400.
- `checkContract({ app, file, title, version, auth, write })` (`auth: 'none'` for a server with no bearer guard; default `'bearer'`) returns what is wrong (`[]` is clean): a byte difference with the committed OpenAPI file, a route with no 2xx schema, an error answer that is no `Problem`. `write: true` rewrites the file.

A handler slower than Bun's 10 s idle timeout: `app.listen({ port, idleTimeout: 255 })`, or `server?.timeout(request, seconds)` before its long work for one route (max 255 s).

## Effect

Effect owns every I/O of a server and Elysia is the edge. Before writing or moving service code, a layer, a job (`jobLayer`), a route's runner or an `HttpClient`, read `src/effect/EFFECT.md`.

- Effect spans and logs reach the collector only through the layers of `basalt-server/effect/tracing` (`tracingLayer`, `loggingLayer`, `providerTracingLayer`, `underActiveSpan`).
- Agent, LLM and Hermes runs never get `Effect.timeout`: only an idle watchdog stops them.

## Doctor

Before running `basalt-server doctor`, setting `basaltServer.strict` or answering a finding, read `src/doctor/DOCTOR.md`; rule ids: `RULES.md`, strict flags: `FLAGS.md`, beside it.
