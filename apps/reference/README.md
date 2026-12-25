# Reference server

A small notes server on Elysia 2, Effect 4, Postgres and Drizzle, with an event stream, a WebSocket, a summary upstream, an OTLP
relay and a nightly job: the first consumer of both packages, and the example service. It uses every part of
`basalt-server` (`docs/example.md` lists each with its file and its test) and a test proves the part under the fault it
exists for. A part is written here first, by hand, before a package takes it. It is private and nothing publishes it.
Elysia is the edge, Effect the service layer; `docs/spikes/effect.md` at the repository root says what that measured.

## Run it

```sh
DATABASE_URL=postgres://<user>@127.0.0.1:5432/<database> \
API_TOKENS=ci:<at least 32 characters> \
bun src/index.ts
```

| Variable | Default | What |
|-|-|-|
| `PORT` | `3000` | `0` takes a free port; the boot line names it |
| `HOST` | `127.0.0.1` | |
| `APP_ENV` | `dev` | `prod` or `dev` |
| `GIT_SHA` | `unknown` | the version `/health` and telemetry report; with `APP_ENV=prod` and an OTLP endpoint it must be a commit sha |
| `DATABASE_URL` | required | the role needs `CREATE` on the database: the migrator creates schema `reference` |
| `PGHOST`, `PGPORT`, `PGUSER` | unset | the host, port and user `DATABASE_URL` leaves out, as libpq reads them; a host that starts with `/` is a socket directory |
| `API_TOKENS` | required | `name:token` pairs separated by commas, each token 32 characters or more, without whitespace |
| `SESSION_SECRET` | unset | 32 characters or more: the secret of Elysia's signature on the `session` cookie, whose value names the caller (an unsafe method or an upgrade from another origin is refused); unset, only a token admits |
| `DATABASE_POOL_MAX` | `2` | sessions of the app's pool |
| `JOBS_POOL_MAX` | `2` | sessions of the job queue's pool |
| `EMAIL_GATEWAY_URL` | unset | where the outbox is delivered; unset, no delivery job runs and rows stay pending |
| `EMAIL_GATEWAY_TOKEN` | unset | its bearer token, required with the URL |
| `HOST_LABEL` | unset | the machine's `host.name` in telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | OTLP base URL, for example `https://otel.example.com`; unset sends nothing |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `name=value` pairs separated by commas, values percent-encoded, sent with every export |
| `SUMMARY_URL` | unset | the summary service the summary routes ask (`POST <url>/summarize`); unset, they answer 503 `summary_unavailable` |
| `SUMMARY_TOKEN` | unset | its bearer token, required with the URL |
| `NOTE_RETENTION_DAYS` | unset | notes older than this are deleted nightly at 03:00 Europe/Berlin; unset, every note is kept |

Set `NODE_ENV=production` beside `APP_ENV=prod`: Elysia reads it to keep internals out of its own answers.

| Route | Token | Answer |
|-|-|-|
| `GET /health` | no | `{status, version, reasons}`, 503 `draining` |
| `POST /notes` | yes | 201, the note; `body` is JSON, 1 to 2000 characters |
| `GET /notes` | yes | the newest 100 |
| `GET /notes/:id` | yes | the note, or a 404 problem document |
| `GET /notes/events` | yes | an event stream: `ready`, then one `note` frame per new note |
| `GET /notes/socket` | yes | a WebSocket upgrade (a header, so not for a browser): `ready`, then one `note` frame per new note; a frame from the client closes it with 1003; a drain closes it with 4002 |
| `POST /notes/:id/summary` | yes | `{id, summary}` from the summary service; an optional body `{maxWords}`; 503 when the service is away |
| `POST /notes/summaries` | yes | `{ids, maxWords?}` (1 to 20): the summaries, four at a time; the first failure stops the rest |
| `POST /telemetry/:signal` | yes | a browser's OTLP body (`traces`, `logs`, `metrics`, at most 1 MiB) sent to the collector with the server's headers: 202, or a problem |
| `GET /openapi.json` | yes | the OpenAPI 3.1 document of the routes above |

## Contract

- A route declares a schema for what it takes and for every status it answers: Elysia `t`, or an Effect Schema through
  Standard Schema (`POST /notes` takes `NewNote`, derived from the table by `drizzle-orm/effect-schema`). Elysia
  validates both, and `@elysia/openapi` reads the Effect one's JSON Schema from `~standard.jsonSchema`. Zod stays for
  the environment.
- A route runs its use case on the one `ManagedRuntime` through `runner` of `basalt-server/effect`. A client that leaves
  interrupts the program, which answers 499 to nobody.
- Every error is an RFC 9457 problem document, `application/problem+json` with `type`, `title`, `status` and
  `detail`. None carries schema internals, input or an error message. A tagged error of the services gets its document
  in `http/problem.ts` (`createErrorProblem` of `basalt-server/effect`), the one place that maps them; a tag without one
  does not compile.
- `openapi.json` in this folder is what `GET /openapi.json` answers. `make spec` rewrites it, and `make check`
  fails when it differs from the routes. Callers in other languages read this file; TypeScript in this repository
  uses Eden on the type `App`, imported in tests only.
- The document comes from `@elysia/openapi`'s generator, as Elysia 2's core makes none, through `checkContract` of
  `basalt-server/elysia`, which also fails a route with no 2xx schema and an error answer that is no problem
  document (`GET /health` 503 is the one listed exception). The plugin is not mounted, so no documentation page
  is served.

## Faults

`docs/example.md` has the table: the upstream's 429 and 5xx storm (`test/summary.test.ts`, on a TestClock), Postgres stopping and starting
under load, SIGTERM with a request, a stream and a socket open (`test/faults.server.test.ts`), a client that leaves and a
fan-out that fails (`test/faults.test.ts`). While Postgres is away a request answers 503 `database_unavailable` with
`Retry-After: 1`, and `/health` says `degraded` (`services/probe.ts` asks on a pool of its own every 5 s, with the tracer off). `make dev-db` starts a
local Postgres from `compose.yaml` for running the app by hand.

## Event stream

`GET /notes/events` is `sseResponse` of `basalt-server/elysia` over the feed; it stays open until the client leaves or the server drains, and drops a client that is 100
notes behind. Nothing is replayed: a client that reconnects reads `GET /notes`. The feed lives in the process,
so a second replica would announce only its own notes.

`test/stream.test.ts` is what a new Elysia 2 candidate has to pass before a server with such a route moves to
it. Two things it holds that Elysia does not do alone: `server.timeout(request, 0)`, or Bun cuts a stream that
is quiet for 10 s, and a first `ready` frame, because headers are sent with the first one. On 2.0.0-rc.5 the
response schema of a stream describes the whole frame (one for the data alone strips it), and `sseSchema`
of `basalt-server/elysia` types it as the stream so that Eden reads it as one.

Boot is environment, telemetry, migration, runtime, listen; a failed step prints one line and exits 1. The runtime
step builds the app layer: the pool, the job queue, the delivery worker and the retention schedule. SIGTERM and SIGINT
turn `/health` to 503, close the sockets with 4002, end the event streams, stop the listener, dispose the runtime (the schedule stops, the job worker
lets its running handler finish, the job queue and the pool close, in reverse of their build), flush telemetry and exit
0; after 20 s the process names the step that hung, flushes telemetry within a second and exits 1. All of that is `basalt-server/lifecycle`. The listener stays open while requests are in flight, at most 5 s,
so a probe reads the 503 instead of a refused connection.

## Outbox

`POST /notes` writes the note, an `outbox` row and a delivery job in one transaction. The job posts the row to
`<EMAIL_GATEWAY_URL><path>` with the bearer token and `Idempotency-Key: <row id>`; any 2xx marks it delivered.
Anything else is tried again after 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h and 24 h; the ninth failure marks
the row `failed`. Delivery is at least once, always under the same key, so the receiver has to know the key.
The one message today is email-gateway's `POST /fpp-daily-analytics` with fixed counters.

The row owns that schedule. The job queue (pg-boss, tables in schema `reference`) only runs a job again when its
handler failed (a minute later) or its process died (about 75 s later). Inside one attempt the `HttpClient` retries a
transient failure twice, unless `Retry-After` asks for more than 5 s, at most 10 requests a second; five failed attempts
in a row open its circuit for a minute. A job nobody has worked is deleted after
a year; its row stays pending. A queue keeps the settings it was created with.

## Schedules

`services/retention.ts` runs on `Schedule.cron` with a time zone, as a fiber of the runtime: it may miss a run while
the process is down, so work that must survive a restart goes through `Jobs`. A run under way finishes before the
runtime is released, and one fiber cannot overlap itself.

## Layout and where each part came from

| Path | What | Taken from |
|-|-|-|
| `src/index.ts` | the only reader of `process.env`; boot and drain steps; the one `ManagedRuntime` (`bootRuntime`) | free-planning-poker `apps/api/src/main.ts` |
| `src/core/` | plain TypeScript: the note and outbox types, the backoff ladder, the environment parsed with Zod; no Effect, no Elysia | free-planning-poker `apps/api/src/env.ts` |
| `src/services/` | Effect only: one `Context.Service` per dependency with its layer, the use cases, the fakes in `fakes.ts`, the app layer in `layer.ts` | written here |
| `src/services/db.ts` | this app's pool limits and migration lock on `basalt-server/effect/db` (the pool on `@effect/sql-pg`, Drizzle's Effect driver, ambient transactions) | free-planning-poker `apps/api/src/db/client.ts` |
| `src/services/jobs.ts` | pg-boss, whose insert joins the caller's transaction | iris `server/src/adapters/` |
| `src/services/gateway.ts` | the gateway on `HttpClientLive` (rate limit, transient retries, circuit breaker) | written here |
| `src/services/summary.ts` | the summary service on `HttpClientLive`, and the use cases that ask it (one note, and a fan-out) | written here |
| `src/services/probe.ts` | the health probe on a pool of its own (`poolLayer`) | written here |
| `src/services/delivery.ts` | the outbox's delivery job and a root span per attempt on the row's trace | the ladder from email-gateway `src/db/jobs.ts` |
| `src/http/` | Elysia: `createApp` and the type `App`, one route factory per resource, the tagged errors' problem documents | iris `server/src/http/` |
| `src/http/origin.ts` | the cookie door's same-origin check: the server's job, as the package's BEARER.md says | written here |
| `src/http/socket.ts`, `src/http/relay.ts` | the WebSocket on Bun's native handler, and the OTLP relay on `createOtlpSender` | `basalt-server/lifecycle`, `basalt-server/telemetry` |
| `src/http/` | the bearer guard, the request span and the token parser come from `basalt-server/elysia` | spike S1 |
| `basalt-server/lifecycle` `drainListener` | the listener's drain step | software-factory `apps/server/src/shutdown.ts` |
| `createFeed<Note>()` in `src/index.ts` | new notes, told to the open streams | `basalt-server/elysia` (written here first) |
| `src/telemetry.ts` | this app's call of `basalt-server/telemetry`; Effect's spans and logs join its providers through `tracingLayer` and `loggingLayer` of `basalt-server/effect/tracing` | the package |
| `.oxlintrc.json` | the backend preset with the strict rules (`basalt-server/oxlint-strict.json`) | the package |
| `oxlint.effect.json`, `tsconfig.json` | the Effect lint, which extends `basalt-server/oxlint-effect.json`, and the allow-list of unstable modules | the package, written here |
| `test/migrations.test.ts` | the drift test | free-planning-poker `apps/api/src/db/migrations.test.ts` |
| `basalt-server/test` | the test database, the smoke's server process, `freePort`, `until`, the recorded telemetry | the package |
| `basalt-server/test/effect` | `memoryTransactions`, `onCommit` and the `TestClock` runtime the fakes and tests run on | the package |

Classes appear only as Effect service tags, tagged errors and the runner's `ClientGone`. Nothing happens at import: a layer is built by
`runtime.context()` in `src/index.ts` (and by the worker a test spawns), so Elysia's AOT dry run opens no connection.

A service with behaviour of its own has one contract suite that the fake and the real one both run:
`test/support/jobs-contract.ts`.

## Lint

`package.json` declares `basaltServer.strict: true`, so `.oxlintrc.json` and `tsconfig.json` extend the strict presets
that turn the flags of `basalt-server`'s `src/doctor/FLAGS.md` on and `make check` typechecks this folder under its own config too.

`make check` lints this folder twice. The root lint applies `.oxlintrc.json`. `test/lint.test.ts` runs the Effect lint (the package preset: no Effect or Elysia in `src/core`, no `try` and no global I/O in `src/services`),
`effect-tsgo oxlint --type-aware --deny-warnings -c oxlint.effect.json src`, and plants a file of banned constructs to
show each rule fires. `@effect/tsgo` supports named oxlint versions only, so this folder pins its own oxlint and
oxlint-tsgolint: a version its README lists, which may trail the root's. An unstable Effect module goes into the
allow-list in `tsconfig.json` by name.

## Tests

`make test` at the repository root. The database, `freePort`, `until` and the recorded telemetry come from
`basalt-server/test`, which starts one private cluster per run and gives every test file a database of its own
(`packages/server/AGENTS.md` says what it needs on the host). Time comes from Effect's `TestClock`, and a gateway is a
`Bun.serve` stub on a free port.

| Shape | File | Runs on |
|-|-|-|
| Unit | `test/notes.test.ts`, `delivery`, `retention` | the services on fakes, time on a `TestClock` |
| Route | `test/app.test.ts`, `test/eden.test.ts` | `createApp` on fakes, through `handle` or Eden |
| Faults | `test/summary.test.ts`, `test/faults.test.ts`, `test/faults.server.test.ts` | the summary client on a TestClock; routes with a client that leaves and a fan-out that fails; a Postgres that stops and a process that is told to stop |
| Socket, relay | `test/socket.test.ts`, `test/relay.test.ts` | `createApp` behind a real listener, a collector stub |
| Stream, request | `test/stream.test.ts`, `test/request.test.ts` | `createApp` on fakes behind a real listener: frames, spans, a client that leaves |
| Gateway | `test/http-gateway.test.ts` | the `HttpClient` against a stub on a free port |
| AOT | `test/aot.test.ts` | Elysia's AOT build of the app, counting connections to a fake Postgres |
| Lint | `test/lint.test.ts` | the Effect lint on `src` and on planted files |
| Store | `test/*.server.test.ts` | a database of the run's private cluster |
| Process smoke | `test/smoke.server.test.ts` | the entry file as a process (`startServerProcess`), on a test database |

## Migrations

Change `src/services/schema.ts`, then `bunx drizzle-kit generate` in this folder and commit `drizzle/`. The drift test
fails a schema change without one. Drizzle 1.0 keeps one folder per migration; `drizzle-kit up` converted the two of
0.45, and the 1.0 migrator names the rows of a journal 0.45 wrote on its first run. The first migration was edited to
`CREATE SCHEMA IF NOT EXISTS`, because the migrator creates the schema for its journal first.
