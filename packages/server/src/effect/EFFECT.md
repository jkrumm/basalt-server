# Effect services

`basalt-server/effect` decides how service code is written: every I/O of a server (database, HTTP calls, time, jobs) is an Effect, and Elysia is the edge that runs one per request. `effect` and every `@effect/*` package are optional peers at the exact versions of `basalt-server/versions.json`, `drizzle-orm` too; a server installs the ones its subpaths need (`basalt-server/effect`: `effect` and `elysia`). Effect 4 modules marked unstable are allowed by name in the server's `tsconfig.json` (`allowedUnstableApis` of the `@effect/language-service` plugin), never by loosening the lint.

## Layout

| Folder | Holds | Imports |
|-|-|-|
| `src/http` | Elysia: routes, `createApp`, the guard | Elysia, the services |
| `src/services` | one `Context.Service` per dependency with its layer, the use cases, the fakes | Effect, no Elysia |
| `src/core` | types, parsing, the environment | neither: the preset bans both |

Only `src/index.ts` reads `process.env`. A server with other folders names them in `package.json`: `"basaltServer": { "layout": { "edge": ["src/app"], "services": ["src/db", "src/jobs"], "core": "src/domain" } }`. Doctor checks that they exist, and that an oxlint config of the server names each services and core folder, because the preset's overrides cover the defaults only: copy its two overrides, with your folders in `files`. A server whose core lives in another workspace package sets `"core": []` (or `""`): doctor then asks for no core folder. Left unset, the default `src/core` is checked only where it exists.

## Parts

| Import | What |
|-|-|
| `basalt-server/effect` `bootRuntime(lifecycle, layer)` | builds the one `ManagedRuntime` as a boot step and disposes it as a drain step (it prints `effect runtime: disposed in N ms`). Register the event streams and the listener first: steps run in registration order. `{ last: true }` disposes it after every ordinary step instead, for a layer that holds the pool the other steps still write to; the `last` steps run in registration order too, so a telemetry flush registered with `{ last: true }` before the call runs before the dispose: register it after `bootRuntime` to keep the spans of the dispose. A drain during the build is no boot failure. |
| `runner(runtime)` | `(program, request) => Promise`: the request's abort signal interrupts the program; a failure is thrown as the error itself; an interrupt is `ClientGone` |
| `jobLayer(options)` | a background job: one fiber that follows a `Schedule`; "Jobs" below |
| `createErrorProblem<AppError>(documents)` | the app's `onError`: a document per tag of your tagged errors, or a function of that error returning one (a missing tag does not compile), validation (a refused body names its fields in `fieldErrors`, `lines[0].qty` to the schema's message, never the sent value; a library whose messages quote the input echoes it), unknown route, defect and `ClientGone` (499) as problem documents. A server error's body says nothing of the error; `report` gets it. A database that is away (`isDatabaseUnavailable`, below) answers 503 `database_unavailable` with `Retry-After: 1` and is not reported. |
| `basalt-server/effect/tracing` (needs `@effect/opentelemetry`, `@opentelemetry/sdk-logs`, `@opentelemetry/resources`) | Effect's spans and logs through the OpenTelemetry bridge; "Tracing and logs" below |
| `HttpClientLive({ key })`, `ResilientHttpClient` | rate limit, transient retries under `retryAfterAtMost`, circuit breaker last; no redirect is followed. Only GET, HEAD, OPTIONS, PUT, DELETE and a POST or PATCH with an `idempotency-key` header are retried: any other request runs once, unless `retryNonIdempotent: true`. Options: `retries`, `retryNonIdempotent`, `retryAfterAtMost` (5xx and 408 only: a 429 waits its `Retry-After` in the limiter, at most `rate.times` times, so put `Effect.timeout` on the call. One without a `Retry-After` is also retried with backoff), `rate`, `breaker`; and three that are off by default and described under "Client spans". |
| `Transactions` | `run(work)`: one ambient transaction; a database error is a defect (`createErrorProblem` answers an outage as a 503) |
| `basalt-server/effect/db` | `databaseLayer({ url, max, applicationName, startupParameters })` (Drizzle's Effect driver and `Transactions` on one `@effect/sql-pg` pool; every connection starts with `idle_in_transaction_session_timeout` 60 s, a key of `startupParameters` replaces it, and `statement_timeout` is the server's own), `Db`, `migrateOnStart({ url, migrationsFolder, migrationsSchema, applicationName, lockNamespace, lockTimeoutMs, statementTimeoutMs })` under an advisory lock that is waited for without limit, each migration statement then under `lock_timeout` 10 s and `statement_timeout` 10 min (0 means no limit); `isDatabaseUnavailable(error)`, which loads no Elysia, for a db layer that retries: a `SqlError` `ConnectionError` or `StatementTimeoutError`, or inside a SQL error Postgres's connection and shutdown codes, a cancelled statement (57014) and the socket and DNS codes, however Drizzle or a `Cause` wraps it |
| `basalt-server/effect/libpq` | `withLibpqDefaults(url, { host, port, user })`: `@effect/sql-pg` reads no `PG*` variable, so a URL without a host needs them folded in. Plain TypeScript: a core folder may import it. |
| `basalt-server/test/effect` | `memoryTransactions` and `onCommit` (a fake store's writes apply when the transaction commits), `testRuntime(layer, { start })` (a `TestClock`; `advance(ms)`) |

A fake is a layer of the same service, written beside it: no module mocks. A test of a schedule advances the `TestClock`; it never sleeps.

## Tracing and logs

All from `basalt-server/effect/tracing`; add each where the server wants it.

| Export | What |
|-|-|
| `tracingLayer` | Effect spans (`withSpan`, SQL, HTTP client) into the provider `startTelemetry` registered, nested under `requestSpan` |
| `underActiveSpan(program)` | the span active at the call is the program's parent. Call it where the route starts the program, `run(underActiveSpan(program), request)`, or once around the runner; the parent then does not rest on the ambient context following Effect's fibers |
| `loggingLayer` | `Effect.log` also leaves as a log record with the trace and span id; `logRecordProcessors` of `startTelemetry` redact it (`dropLogErrorMessages` for error messages: log the cause, not its message in the text). The console keeps its lines |
| `providerTracingLayer(provider)` | spans on a tracer provider the caller owns: no global tracer provider or ambient span is read and none is changed, the dispose leaves it open. Pass the parent in (`OtelTracer.withSpanContext(program, step.spanContext())`) |

- Build the runtime after `startTelemetry`: `loggingLayer` reads the global provider once.
- A server with its own `Logger.layer([...])` provides it outside `loggingLayer` (later in the `pipe`): the other way round it replaces the bridge's logger.
- Make `telemetry.shutdown()` a `{ last: true }` drain step: what the other steps and the runtime's dispose end is then still sent. With `bootRuntime(..., { last: true })` register it after that call.

## Lint

Run the Effect lint beside the plain one, with a config of its own that extends both presets (the tool's, then this one):

```json
{ "extends": ["./node_modules/@effect/tsgo/oxlint-presets/recommended.json", "./node_modules/basalt-server/oxlint-effect.json"] }
```

`effect-tsgo oxlint --type-aware --deny-warnings -c oxlint.effect.json src`. In `src/services` it bans `try`, `fetch`, timers, `new Promise`, `Promise.all` and `.race` in an Effect, `Date`, `process.env`, a class that extends `Error`, an `async` function, a floating Effect and an unstable module; `src/core` may import neither Effect nor Elysia. `promise-race-in-effect` misses an inline array and `promise-all-in-effect` fires only on a mapped one.

`@effect/tsgo` supports named oxlint and oxlint-tsgolint versions only. `effect-tools.json` lists the sets that work together; the first carries the oxlint of `basalt-config`'s `toolPins` and the oxlint-tsgolint of this repo's root (a test holds both equal), so a server on the current `basalt-config` passes its pin check and doctor's `effect-tools` together: `@effect/tsgo` 0.74.4 with oxlint 1.96.0 and oxlint-tsgolint 7.0.2009. Doctor names a server whose three are not one of the sets.

## Client spans

Effect's `HttpClient` marks every 4xx and 5xx response a failed client span (`error.type`, an error exit) and ends the span when the headers arrive. Three options of `HttpClientLive` change that; with none set, Effect's span is untouched. With any set, the package starts the client span itself, one per attempt below the retries, with Effect's attributes (`http.request.method`, `url.*`, `server.*`, `http.response.status_code`, propagation headers; no header capture, no `url.template`).

| Option | Effect |
|-|-|
| `toleratedStatus(status)` | a 4xx or 5xx it accepts keeps `http.response.status_code`, gets `basalt.http.status.tolerated: true`, no `error.type` and no error exit. Retries and the breaker are unchanged: a tolerated 503 is still retried and still counts as a failed attempt. |
| `sanitizeError(error)` | the exception event and status message of a failed span come from the `Error` it returns; the caller gets the original. A throw records `request failed`. It covers the errors of the span (a connection error names the full URL, query included), not `url.full`: that follows `UrlParams.CurrentRedactedNames`. |
| `idleTimeout` | a response body with no byte for this long is aborted (the reader fails with a `TimeoutError`); each chunk re-arms it, and it runs only while a read waits, so a slow consumer never trips it. Time to headers is not covered, and it is never a total time. The span stays open until the body ends and gets `basalt.http.body.outcome`: `complete`, `cancelled` (the reader stopped), `error` or `abandoned` (the watchdog fired). A 4xx or 5xx ends at its headers. |

## Jobs

`jobLayer({ name, schedule, run, report, immediate, interruptible? })` is a layer that forks one fiber into its own scope; it needs what `run`, `schedule` and `report` need. Write no loop of your own.

- `schedule` is any `Schedule` (`Schedule.cron`, `spaced`, `fixed`). `immediate: true` runs once at start and then follows it; `false` waits for its first step.
- Each run is a root span `job.<name>`, a trace of its own: provide `tracingLayer` to the layer to export it. `run` has a scope of its own.
- A failure or defect goes once to `report(cause)`, inside the run's span; the loop goes on. Nothing is retried or logged by the runner: use `Effect.retry` in `run`. A schedule that fails is reported too, and ends the loop.
- A run is uninterruptible: a drain waits for the one under way, and none starts after it. A time limit inside `run` still works.
- `interruptible: true` lets a drain end the run under way, for a job that only waits or may be cut off anywhere: its finalizers run, and it is not reported, counted or timed. Wrapping `run` in `Effect.interruptible` instead reports every drain as a failure.
- Each run, except one a drain ends, counts `basalt.job.runs` and records `basalt.job.duration` (`src/telemetry/SIGNALS.md`).
- It keeps nothing across a restart: work that must survive one goes through a queue.

## Time limits

`Effect.timeout` fits a call to a service with a known bound. An agent, LLM or Hermes run never gets one: it runs as long as the work takes, and only an idle watchdog (no output for N minutes) stops it.

## Transactions and time limits

`Effect.timeout` around `Transactions.run` does not bound BEGIN, COMMIT or ROLLBACK: Effect's `withTransaction` runs them under `uninterruptibleMask` and restores only the connection wait and the body ([Effect-TS/effect#11477](https://github.com/Effect-TS/effect/issues/11477), effect and `@effect/sql-pg` 4.2.0). When the database stops answering without closing the socket, the run outlives its deadline until the answer comes or the socket closes, and a pooled connection keeps its locks. `test/effect/transactions.server.test.ts` measures it with a TCP proxy that holds the client's bytes (`halt()` closes the sockets, so it shows a database that is gone, not one that is silent): a 1 s `Effect.timeout`, a pool of one, the proxy silent from the phase named.

| Silent from | Ends at the deadline | Pool once the proxy forwards again | Locks while silent |
|-|-|-|-|
| BEGIN | no | serves | none: the server never saw BEGIN |
| a statement of the body | no, its ROLLBACK waits as well | serves | held |
| COMMIT | no | serves | held |
| ROLLBACK of a failing body | no | serves | held |
| COMMIT, `idle_in_transaction_session_timeout` 1 s | yes: the server ends the session at 1 s and the COMMIT fails | serves | released after 1 s |
| `halt()` during the body | yes: the statement fails with a lost connection at once | serves after `resume()` | none |

- A deadline around `Transactions.run` bounds the work between BEGIN and COMMIT only while the database answers. The server's limits end a session that does not: the pool sends `idle_in_transaction_session_timeout` 60 s on every connection, so a transaction that holds locks and does nothing is ended by the server within a minute. A key in `startupParameters` replaces it.
- `statement_timeout` has no default, because a server with a long statement would fail on the bump. A server sets its own to bound a statement that never answers.
- `migrateOnStart` uses a pool of its own without these settings, and its own limits (`lockTimeoutMs`, `statementTimeoutMs`).
- All pending migrations run in one transaction, so a migration cannot hold `CREATE INDEX CONCURRENTLY`: build such an index outside the migrator.
- The test asserts the table, so a fixed Effect turns it red: then drop this section's first paragraph and the four hang cases.
