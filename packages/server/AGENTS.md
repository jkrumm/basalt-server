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
- To send records already encoded (a browser's OTLP body your route received, or a replay with its own resource, IDs and timestamps), use `createOtlpSender({ endpoint, headers, timeoutMs, maxInFlight, maxBodyBytes })` from `basalt-server/telemetry`; no own `fetch` to the collector. Call `send({ signal, encoding, body, contentEncoding })`: `encoding` is `'json'` (string or bytes) or `'protobuf'` (bytes). It sends your `headers`, `content-type` and `content-encoding`, never a client's header. A body over `maxBodyBytes` (optional; set it on a relay) is `too_large`; it counts bytes you already read, so bound the read too (`maxRequestBodySize`). Route, rate limit and payload stay yours. Count the returned `outcome`; `timeout` and `unreachable` also carry `error`, the fetch error's message, to log; `accepted` means HTTP 2xx, not record-level acceptance. The sender does not queue, follow redirects or retry.
- Before starting a root span on your own trace id (a job id) or asserting on spans or logs in a test, read `src/telemetry/TRACES.md`: `startRootSpan` and `recordingTelemetry` own both.

- Before adding a span, metric or log of its own, read `src/telemetry/SIGNALS.md`: meter timing, series that end, names.

## Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `basalt-config`'s `oxlint` and `oxlint-tsgolint` versions. The preset reads the server's own `basalt-config`, a peer: declare it, exactly pinned.

```json
{ "extends": ["./node_modules/basalt-server/oxlint.json"], "ignorePatterns": ["node_modules", "dist", "coverage"] }
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, `src/http/` and `test/`. The `@opentelemetry/*` ban holds in `test/` too.
- No `mock.module`: make the dependency a port with a fake.
- `basalt/serve-port-zero`, in test files: `Bun.serve({ port: 0 })` needs a `hostname`, or another process can answer on the port. Name `'127.0.0.1'`. The rule is a JS plugin, `src/lint/serve-port-zero.mjs`, loaded by the preset's `jsPlugins`.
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
- A process smoke: `startServerProcess({ entry, env, cwd?, preload?, healthPath? })` runs the entry on a free port (as `PORT`, or `portVariable`), resolves once `healthPath` (default `/health`) answers 2xx and gives `base`, `health()` (the same path), `output()`, `stop()` (SIGTERM, then `{ code, stdout, stderr }`) and `kill()` for `afterAll`; `runServerProcess` runs a boot that must fail to its end. `env` is the whole environment. Give the test a timeout above `timeoutMs` (30 s).

## Coverage

Before setting a `bunfig.toml` coverage gate, read `src/test-kit/COVERAGE.md`: keys, floors, a miss.

## Lifecycle

`basalt-server/lifecycle` owns signals, boot failures, drain and health: no `process.on` or `process.exit`.

```ts
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] }) // first line of the entry file
const env = await lifecycle.boot('environment', () => parseEnv(process.env))
lifecycle.onDrain('listener', () => drainListener(server))
app.get('/health', () => lifecycle.health.response())
```

- Before a boot step, a drain step, `/health` or a shutdown, read `src/lifecycle/DRAIN.md`: signals, exit codes, timeouts and the listener.

- Before serving a WebSocket, read `src/lifecycle/WEBSOCKETS.md`: the native handler, the socket drain, close code 4002.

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

Before running `basalt-server doctor` or answering a finding, read `src/doctor/DOCTOR.md`; rule ids: `src/doctor/RULES.md`.
