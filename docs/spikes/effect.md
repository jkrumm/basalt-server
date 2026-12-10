# Spike: Effect 4.2 as the reference app's service layer

Effect 4.2 carries the reference app's service layer, and all seven marks pass. Two passed by another road than the plan
named: the OpenAPI schema needs no `mapJsonSchema`, and the `try` ban is a local oxlint rule, because oxlint has no
`no-restricted-syntax`. What moves into `packages/server` and `basalt-config` is the table at the end.

| Package | Pin |
|-|-|
| `effect`, `@effect/opentelemetry`, `@effect/sql-pg` | 4.2.0 |
| `drizzle-orm`, `drizzle-kit` | 1.0.0-rc.6 |
| `@effect/tsgo` | 0.74.4 |
| `oxlint` | 1.96.0, the root's version and the one `@effect/tsgo` 0.74.4 takes |
| `oxlint-tsgolint` | 7.0.2009, likewise |

The root and `apps/reference` both lint with oxlint 1.96.0, the oxlint that `@effect/tsgo` 0.74.4 takes. That set is the
first of `effect-tools.json`; the 0.74.1 set stays supported until the next major.

## Marks

1. **Spans reach ClickStack nested under the request span: pass.** One `POST /notes` against the entry file, exporting to
   a local ClickStack, gave trace `3caee6cc4c19dfc0f73810c4b88a31e6`: `POST /notes` (Server, root) → `notes.create` →
   `sql.transaction` → `outbox.queue` → pg-boss's `send outbox-delivery`, with the SQL client spans under each. Query:
   `agw hdx query clickstack_table '{"sourceId":"<Traces>","select":[{"aggFn":"count"}],"groupBy":"TraceId, SpanName,
   SpanKind, SpanId, ParentSpanId, StatusCode","where":"ServiceName = '\''basalt-reference'\''","whereLanguage":"sql",
   "startTime":"2026-12-09T05:00:00Z","endTime":"2026-12-09T06:00:00Z"}' --env local`. `test/request.test.ts` holds the
   nesting on every `make check`. The deployed app sets no OTLP endpoint, so production sends no spans to compare.
2. **The drain disposes the runtime within its deadline: pass.** The same run, with the delivery worker, the retention
   fiber and both pools up, printed `effect runtime: disposed in 18 ms` and `drained in 54 ms` on SIGTERM, then exited 0
   with an empty stderr; the deadline is 20 s. `test/smoke.server.test.ts` asserts the line and the exit.
3. **The Elysia 2 AOT dry run opens no pool: pass.** `test/aot.test.ts` runs `Bun.build` with `aot(entry)` of
   `elysia/plugin/aot/bun`, in the app's directory, on an entry that wires every service to a TCP listener posing as
   Postgres. The build succeeds with no log line, and the listener counts 0 connections. The reason: a layer builds
   only in `runtime.context()`, which the entry file calls and the AOT entry does not.
4. **HttpClient retries show on the span: pass.** In the run above the stub gateway answered 503, 503, 202. Trace
   `3117f495a14c44a0993569f4889fe09c`, the outbox row's id, has `outbox.deliver` as its root and three `POST` client
   spans under it with status Error, Error, Unset and `http.response.status_code` set (same query).
   `test/http-gateway.test.ts` asserts the three spans and their codes.
5. **The OpenAPI document carries the Effect schema: pass, without `mapJsonSchema`.** `POST /notes` takes `NewNote`,
   derived from the table by `drizzle-orm/effect-schema` and refined. `Schema.toStandardJSONSchemaV1` adds
   `~standard.jsonSchema`, which `@elysia/openapi` reads as it is: `openapi.json` now has `$schema` 2020-12,
   `minLength` 1, `maxLength` 2000 and `pattern` `^[^\0]*$` for the body (`make spec`, checked by `bun scripts/openapi.ts`).
   `isPattern` reaches the JSON Schema only from a RegExp with the `u` flag. In v4 the export is
   `Schema.toJsonSchemaDocument`; `JSONSchema.make` is gone. `mapJsonSchema` is an option of the `@elysia/openapi`
   plugin that `openApiDocument` does not pass through, and a Standard JSON Schema does not need it.
6. **The TryStatement ban fires on a planted try: pass, through a local rule.** `test/lint.test.ts` plants a file in
   `src/services`: `reference(no-try-statement)` and `effecttsgo(try-catch-in-effect-gen)` fire at its `try`. The same file holds one
   instance of each other ban (`fetch`, `setTimeout`, `new Promise`, `Promise.all` and `Promise.race`, `Date.now()`,
   `process.env`, a class extending `Error`, an `async` function, a floating Effect, an unstable module), and each rule fires. `eslint-js/no-restricted-syntax` does not exist: `oxlint --rules` lists no
   `no-restricted-syntax`, and ESLint's rule as a JS plugin needs the `eslint` package for one node type. The standard
   ships the 20-line rule instead (`lint/no-try.mjs`).
7. **A client disconnect interrupts the running effect: pass.** The runner passes `request.signal` to
   `runPromiseExit`. `test/request.test.ts` aborts a `GET /notes` whose store never answers: the program's
   `onInterrupt` runs, the request answers 499 to nobody, and the app's `report` is not called (no 500, no error line).

## Findings

- **`@effect/sql-pg` reads none of libpq's `PG*` variables.** postgres.js and pg take the host and user a URL leaves out
  from `PGHOST` and `PGUSER`. The deployed app logs in as a peer over a Unix socket with `postgres:///basalt_reference`
  and both variables set. Its first deploy went to `localhost` over TCP and failed at `migrate` with
  `PgConnection: No password configured`, then rolled back. `parseEnv` now folds the variables into the URL as `host`,
  `port` and `user` parameters, the URL's own values winning (`test/env.test.ts`, and `test/db.test.ts` against a
  Unix listener). The test cluster listens on TCP only, so no other test reached this path. The redeploy of `232d3fd`
  logged in over the socket, named the two rows of the journal 0.45 wrote (ids 1 and 2, nothing applied twice) and
  passed `make verify`.
- **Drizzle's Effect driver** is `drizzle-orm/effect-postgres` (`makeWithDefaults()` on `@effect/sql-pg`'s `PgClient`),
  its migrator `drizzle-orm/effect-postgres/migrator`. `sql.withTransaction` makes a transaction ambient: Drizzle's
  queries join it, and so does pg-boss's insert, whose `db.executeSql` runs `sql.unsafe` on the caller's captured context.
- **`drizzle-orm/effect-schema`** decodes every column of both tables: uuid, text, a text enum, integer, jsonb and
  timestamps with precision 3, nullable or not. No column needed a codec. Three wrinkles: a timestamp's JSON Schema is
  `{type: string}` without a format, `jsonb().$type<…>()` is not carried (any JSON decodes), and a nullable insert column
  repeats `{type: null}` three times.
- **Drizzle 1.0 migrations.** `drizzle-kit up` converted the 0.45 folder, but kept 0.45's spelling
  `timestamp (3) with time zone` in the snapshots, so the next `generate` wrote a no-op `ALTER`; the snapshots were
  corrected by hand. The 1.0 migrator names the rows of a journal 0.45 wrote and applies nothing twice
  (`test/postgres-notes.server.test.ts`).
- **Tracing** is `OtelTracer.layerGlobal` on the provider `startTelemetry` registers: one exporter. `startTelemetry`
  takes no sampler and no span limits, so neither is set. The layer build's `PgDrizzle.make` and `sql.connect` arrive as
  root spans, and `@effect/sql-pg` names a statement's span after the database (`BEGIN <database>`), not the statement.
- **`FetchHttpClient.RequestInit`** is read from the requesting fiber, not from the layer: merged into the gateway's
  layer, `{redirect: 'manual'}` never reached `fetch`, which followed a 302 with the bearer token. The gateway provides
  it on each request.
- **Lint presets.** The backend preset's `correctness` and `suspicious` categories turn on Effect rules the recommended
  preset leaves off. One, `strict-effect-provide`, flagged the migration's own entry point, which carries a disable comment.
- **Lint gaps.** `promise-race-in-effect` misses an inline array, `promise-all-in-effect` fires only on a mapped one, and
  neither fires outside an Effect callback.
- **Unstable modules.** `effect/http`, `effect/persistence`, `effect/sql`, `PgClient` and `OtelTracer` are
  `@stability unstable`, the circuit breaker experimental. The allow-lists live in `apps/reference/tsconfig.json`.
- **Schedules.** `Schedule.cron` with a time zone, forked into the layer's scope, replaces croner: on a `TestClock`
  nothing runs one millisecond before 03:00 Europe/Berlin and one run happens at it (`test/retention.test.ts`).

## What moves into the packages

Moved by plan row be-effect-standard: the parts are in `packages/server/src/effect/` (`basalt-server/effect`), `src/test-kit/effect.ts`, `oxlint-effect.json` and the doctor's `effect-*` rules. The table is the plan as drawn; where the package differs, the package's `src/effect/EFFECT.md` is right.

| Part | Now in | Into |
|-|-|-|
| the runner: an Effect per request on one `ManagedRuntime`, interrupted by the request's signal, 499 on an interrupt | `apps/reference/src/http/run.ts` | `packages/server/src/elysia/run.ts` |
| tagged errors to problem documents, one map that fails to compile without an entry per tag | `apps/reference/src/http/problem.ts` | `packages/server/src/elysia/problem.ts` |
| the runtime boot step that tolerates a drain during the build, and the dispose drain step with its line | `apps/reference/src/index.ts` | `packages/server/src/lifecycle/runtime.ts` |
| the tracer bridge, and new `sampler` and `spanLimits` options on `startTelemetry` | `apps/reference/src/services/layer.ts` | `packages/server/src/telemetry/index.ts` |
| the resilient `HttpClient`: rate limit, transient retries under `retryAfterAtMost`, circuit breaker last, `RequestInit` per request | `apps/reference/src/services/gateway.ts` | `packages/server/src/effect/http-client.ts` |
| `Transactions` and its fake, whose writes apply on commit | `apps/reference/src/services/db.ts`, `fakes.ts` | `packages/server/src/effect/`, `packages/server/src/test-kit/` |
| the Effect lint: `oxlint.effect.json`, the `try` rule, the `src/core` import ban | `apps/reference/oxlint.effect.json`, `.oxlintrc.json`, `lint/no-try.mjs` | `packages/server/oxlint.effect.json`, `packages/server/src/lint/no-try.mjs` |
| the `@effect/tsgo` trio, once 0.74.3 matches the root's oxlint | `apps/reference/package.json` | `packages/basalt-config/package.json` `toolPins` |
| the `PG*` defaults a database URL leaves out, folded in before `@effect/sql-pg` reads it | `apps/reference/src/core/env.ts` | `packages/server/src/effect/`, beside the pool |
| `mapJsonSchema` passed through, for a schema without `~standard.jsonSchema` | not needed here | `packages/server/src/elysia/contract.ts` `openApiDocument` |
