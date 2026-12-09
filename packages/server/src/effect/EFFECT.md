# Effect services

`basalt-server/effect` decides how service code is written: every I/O of a server (database, HTTP calls, time, jobs) is an Effect, and Elysia is the edge that runs one per request. `effect` and every `@effect/*` package are optional peers at the exact versions of `basalt-server/versions.json`, `drizzle-orm` too; Effect 4 modules marked unstable are allowed by name in the server's `tsconfig.json` (`allowedUnstableApis` of the `@effect/language-service` plugin), never by loosening the lint.

## Layout

| Folder | Holds | Imports |
|-|-|-|
| `src/http` | Elysia: routes, `createApp`, the guard | Elysia, the services |
| `src/services` | one `Context.Service` per dependency with its layer, the use cases, the fakes | Effect, no Elysia |
| `src/core` | types, parsing, the environment | neither: the preset bans both |

Only `src/index.ts` reads `process.env`. A server with other folders names them in `package.json`: `"basaltServer": { "layout": { "edge": ["src/app"], "services": ["src/db", "src/jobs"], "core": "src/domain" } }`. Doctor checks that they exist, and that an oxlint config of the server names each services and core folder, because the preset's overrides cover the defaults only: copy its two overrides, with your folders in `files`.

## Parts

| Import | What |
|-|-|
| `basalt-server/effect` `bootRuntime(lifecycle, layer)` | builds the one `ManagedRuntime` as a boot step and disposes it as a drain step (it prints `effect runtime: disposed in N ms`). Register the event streams and the listener first: steps run in registration order. A drain during the build is no boot failure. |
| `runner(runtime)` | `(program, request) => Promise`: the request's abort signal interrupts the program; a failure is thrown as the error itself; an interrupt is `ClientGone` |
| `createErrorProblem<AppError>(documents)` | the app's `onError`: a document per tag of your tagged errors (a missing tag does not compile), validation, unknown route, defect and `ClientGone` (499) as problem documents. A server error's body says nothing of the error; `report` gets it. A lost or refused database connection (a `SqlError` `ConnectionError`, or Postgres's shutdown and connection codes inside one) answers 503 `database_unavailable` with `Retry-After: 1` and is not reported. |
| `tracingLayer` | Effect spans into the provider `startTelemetry` registered, nested under `requestSpan` |
| `HttpClientLive({ key })`, `ResilientHttpClient` | rate limit, transient retries under `retryAfterAtMost`, circuit breaker last; no redirect is followed. Options: `retries`, `retryAfterAtMost` (5xx and 408 only: a 429 waits its `Retry-After` in the limiter, so put `Effect.timeout` on the call), `rate`, `breaker`. |
| `Transactions` | `run(work)`: one ambient transaction; a database error is a defect (`createErrorProblem` answers a lost connection as a 503) |
| `basalt-server/effect/db` | `databaseLayer({ url, max, applicationName, startupParameters })` (Drizzle's Effect driver and `Transactions` on one `@effect/sql-pg` pool), `Db`, `migrateOnStart({ url, migrationsFolder, migrationsSchema, applicationName, lockNamespace })` under an advisory lock |
| `basalt-server/effect/libpq` | `withLibpqDefaults(url, { host, port, user })`: `@effect/sql-pg` reads no `PG*` variable, so a URL without a host needs them folded in. Plain TypeScript: a core folder may import it. |
| `basalt-server/test/effect` | `memoryTransactions` and `onCommit` (a fake store's writes apply when the transaction commits), `testRuntime(layer, { start })` (a `TestClock`; `advance(ms)`) |

A fake is a layer of the same service, written beside it: no module mocks. A test of a schedule advances the `TestClock`; it never sleeps.

## Lint

Run the Effect lint beside the plain one, with a config of its own that extends both presets (the tool's, then this one):

```json
{ "extends": ["./node_modules/@effect/tsgo/oxlint-presets/recommended.json", "./node_modules/basalt-server/oxlint-effect.json"] }
```

`effect-tsgo oxlint --type-aware --deny-warnings -c oxlint.effect.json src`. In `src/services` it bans `try`, `fetch`, timers, `new Promise`, `Promise.all` and `.race` in an Effect, `Date`, `process.env`, a class that extends `Error`, an `async` function, a floating Effect and an unstable module; `src/core` may import neither Effect nor Elysia. `promise-race-in-effect` misses an inline array and `promise-all-in-effect` fires only on a mapped one.

`@effect/tsgo` supports named oxlint and oxlint-tsgolint versions only. `effect-tools.json` lists the sets that work together; doctor's `effect-tools` names a server whose three are not one of them.

## Time limits

`Effect.timeout` fits a call to a service with a known bound. An agent, LLM or Hermes run never gets one: it runs as long as the work takes, and only an idle watchdog (no output for N minutes) stops it.
