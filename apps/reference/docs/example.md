# The example service

The reference app uses every part `basalt-server` exports, wired the way a real server wires it, and a test proves each
under the fault that part exists for. `bun scripts/example-parts.ts` (a step of `make check`) fails when a part
is not imported by `src/` or `test/`, or is missing from the tables below, or names a file that does not exist or does not import it.

Not shown, on purpose: `.` (a placeholder with no export), `process` (this app runs no child process; the package test runs the
real runner), `test/node` (the test kit of a server on Node; this app runs on Bun), `sqlite` and `test/sqlite` (this app is
Postgres; the package tests run both on `bun:sqlite`). The config files (`oxlint-strict.json` with the `oxlint.json` it extends, `tsconfig-strict.json`, `oxlint-effect.json`, `versions.json`) are read by `.oxlintrc.json`, `tsconfig.json`, `oxlint.effect.json` and `test/versions` of the package.

Paths are from `apps/reference`. A `*.server.test.ts` needs the PostgreSQL 16+ binaries on the host (`basalt-server/test` starts its own cluster).

## What each fault shows

| Fault | What happens | Test |
|-|-|-|
| The upstream answers 429 with `Retry-After: 2` | one wait of 2 s on the TestClock, one retry, success; the refused and the retried request are two client spans under `summary.request` | `test/summary.test.ts` |
| A 5xx storm | five failed calls (three requests each) open the circuit; the sixth sends nothing and fails `circuit_open`; a minute later one probe goes out | `test/summary.test.ts` |
| Postgres stops and starts under load | requests answer 503 `database_unavailable` with `Retry-After`, `/health` says `degraded`, then 200 and `ok`; the job in flight when it went is delivered, no row is lost | `test/faults.server.test.ts` |
| SIGTERM mid-request, mid-stream | the request in flight is answered, the stream ends, the socket closes with 4002, the process exits 0 inside `DRAIN_DEADLINE_MS` | `test/faults.server.test.ts`, `test/smoke.server.test.ts` |
| A client leaves | the effect is interrupted, the fetch to the upstream is cancelled, nothing is reported | `test/faults.test.ts` |
| A fan-out fails | `Effect.forEach` with concurrency stops its siblings on the first typed failure; no sibling outlives the answer | `test/faults.test.ts` |

Time that matters runs on a `TestClock`: the retry waits, the breaker's minute, the delivery ladder, the retention schedule. A
test that waits on real I/O polls with `until`. `test/clock-discipline.test.ts` fails a wall-clock sleep over one second,
bar the one in `test/stream.test.ts` that measures Bun's own idle timer.

## Which part, where, proved by which test

### `basalt-server/effect`

| Part | File | Test |
|-|-|-|
| `HttpClientLive`, `ResilientHttpClient` | `src/services/summary.ts` | `test/summary.test.ts`, `test/http-gateway.test.ts` |
| `runner` | `src/index.ts` | `test/faults.test.ts` |
| `ClientGone` | `test/faults.test.ts` | `test/faults.test.ts` |
| `createErrorProblem` | `src/http/problem.ts` | `test/summary-routes.test.ts`, `test/faults.server.test.ts` |
| `bootRuntime` | `src/index.ts` | `test/smoke.server.test.ts` |
| `jobLayer` | `src/services/retention.ts` | `test/retention.test.ts` |
| `Transactions` | `src/services/notes.ts` | `test/postgres-notes.server.test.ts` |

### `basalt-server/effect/tracing`

| Part | File | Test |
|-|-|-|
| `tracingLayer` | `src/services/layer.ts` | `test/faults.test.ts` |
| `loggingLayer` | `src/services/layer.ts` | `test/tracing.test.ts`, `test/smoke.server.test.ts` |
| `underActiveSpan` | `src/index.ts` | `test/tracing.test.ts` |
| `providerTracingLayer` | `test/tracing.test.ts` | `test/tracing.test.ts` |

### `basalt-server/effect/db`, `/effect/libpq`

| Part | File | Test |
|-|-|-|
| `Db` | `src/services/notes.ts` | `test/postgres-notes.server.test.ts` |
| `databaseLayer` | `src/services/db.ts` | `test/db.test.ts` |
| `migrateOnStart` | `src/services/db.ts` | `test/migrations.test.ts` |
| `poolLayer` | `src/services/probe.ts` | `test/faults.server.test.ts` |
| `isDatabaseUnavailable` | `test/postgres-notes.server.test.ts` | `test/postgres-notes.server.test.ts` |
| `withLibpqDefaults` | `src/core/env.ts` | `test/env.test.ts` |

### `basalt-server/elysia`

| Part | File | Test |
|-|-|-|
| `bearer` | `src/http/app.ts` | `test/app.test.ts`, `test/socket.test.ts` |
| `readSignedCookie` | `src/http/app.ts` | `test/app.test.ts` |
| `requestSpan` | `src/http/app.ts` | `test/request.test.ts` |
| `healthRoutes` | `src/http/app.ts` | `test/app.test.ts` |
| `Problem` | `src/http/problem.ts` | `test/app.test.ts` |
| `PROBLEM_TYPE` | `test/relay.test.ts` | `test/relay.test.ts`, `test/faults.server.test.ts` |
| `problemResponse` | `src/http/notes.ts` | `test/socket.test.ts` |
| `problemFromError` | `test/problem.test.ts` | `test/problem.test.ts` |
| `optionalJson` | `src/http/notes.ts` | `test/summary-routes.test.ts` |
| `openApiDocument` | `src/http/openapi.ts` | `test/smoke.server.test.ts` |
| `checkContract` | `test/contract.test.ts` | `test/contract.test.ts` |
| `sseResponse`, `sseSchema` | `src/http/notes.ts` | `test/stream.test.ts`, `test/eden.test.ts` |
| `SSE_HEARTBEAT_MS` | `src/http/notes.ts` | `test/stream.test.ts` |
| `encodeFrame`, `FEED_BACKLOG` | `test/stream.test.ts` | `test/stream.test.ts` |
| `createFeed` | `src/index.ts` | `test/stream.test.ts`, `test/socket.test.ts` |
| `parseTokens` | `src/core/env.ts` | `test/env.test.ts` |
| `matchToken`, `MIN_TOKEN_LENGTH`, `namedToken` | `test/env.test.ts` | `test/env.test.ts` |

### `basalt-server/lifecycle`

| Part | File | Test |
|-|-|-|
| `createLifecycle`, `drainListener` | `src/index.ts` | `test/smoke.server.test.ts` |
| `errorLine` | `src/services/gateway.ts` | `test/jobs.server.test.ts` |
| `createHealth` | `src/http/spec.ts` | `test/app.test.ts` |
| `drainSockets` | `src/http/socket.ts` | `test/socket.test.ts`, `test/faults.server.test.ts` |
| `DRAIN_CLOSE_CODE`, `SOCKETS_BOUND_MS` | `test/socket.test.ts` | `test/socket.test.ts` |
| `DRAIN_DEADLINE_MS` | `test/faults.server.test.ts` | `test/faults.server.test.ts`, `test/smoke.server.test.ts` |

### `basalt-server/job`

| Part | File | Test |
|-|-|-|
| `startJob`, `runJob`, `DURATION_BOUNDARIES` | `test/job.test.ts` | `test/job.test.ts` |

### `basalt-server/env`

| Part | File | Test |
|-|-|-|
| `parseEnv` | `src/core/env.ts` | `test/env.test.ts` |

### `basalt-server/telemetry`

| Part | File | Test |
|-|-|-|
| `startTelemetry` | `src/telemetry.ts` | `test/telemetry.test.ts` |
| `parseOtlpHeaders` | `src/core/env.ts` | `test/env.test.ts` |
| `dropLogErrorMessages` | `src/telemetry.ts` | `test/telemetry.test.ts` |
| `withSpan` | `test/telemetry.test.ts` | `test/telemetry.test.ts` |
| `createLog` | `src/index.ts` | `test/telemetry.test.ts` |
| `createOtlpSender` | `src/http/relay.ts` | `test/relay.test.ts` |
| `startRootSpan`, `trace`, `SpanKind`, `SpanStatusCode`, `metrics`, `logs`, `SeverityNumber` | `src/services/delivery.ts` | `test/delivery.test.ts` |
| `context`, `propagation`, `ROOT_CONTEXT` | `test/faults.test.ts` | `test/faults.test.ts` |

### `basalt-server/test`, `/test/effect`

| Part | File | Test |
|-|-|-|
| `recordingTelemetry` | `test/delivery.test.ts` | `test/delivery.test.ts`, `test/summary.test.ts` |
| `recordingFetch`, `testRuntime` | `test/support/upstream.ts` | `test/summary.test.ts` |
| `memoryTransactions`, `onCommit` | `src/services/fakes.ts` | `test/notes.test.ts` |
| `manualClock` | `test/core.test.ts` | `test/core.test.ts` |
| `until` | `test/faults.server.test.ts` | `test/faults.server.test.ts` |
| `freePort` | `test/smoke.server.test.ts` | `test/smoke.server.test.ts` |
| `startServerProcess`, `runServerProcess` | `test/smoke.server.test.ts` | `test/smoke.server.test.ts` |
| `startTestDatabase` | `test/postgres-notes.server.test.ts` | `test/postgres-notes.server.test.ts` |
| `startTestCluster` | `test/faults.server.test.ts` | `test/faults.server.test.ts` |

## The routes that show them

| Route | What it shows |
|-|-|
| `POST /notes/:id/summary` | the `HttpClient` service against an upstream; an optional JSON body (`optionalJson`); a 503 when the service is away |
| `POST /notes/summaries` | a fan-out of up to 20 notes, four at a time |
| `GET /notes/socket` | a WebSocket upgrade behind the bearer guard, served from Bun's native handler and drained with 4002 |
| `POST /telemetry/:signal` | a browser's OTLP body relayed with the server's credentials |

`SUMMARY_URL` and `SUMMARY_TOKEN` (both or neither) name the summary service; without them the routes answer 503
`summary_unavailable`, and the deployed app runs that way. `make dev-db` starts the local Postgres of `compose.yaml`.
