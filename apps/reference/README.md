# Reference server

A small notes server on Elysia 2, Postgres and Drizzle, with an event stream and a nightly job: the first consumer of both packages. A part is
written here first, by hand, before a package takes it. It is private and nothing publishes it.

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
| `API_TOKENS` | required | `name:token` pairs separated by commas, each token 32 characters or more, without whitespace |
| `DATABASE_POOL_MAX` | `2` | sessions of the app's pool |
| `JOBS_POOL_MAX` | `2` | sessions of the job queue's pool |
| `EMAIL_GATEWAY_URL` | unset | where the outbox is delivered; unset, no delivery job runs and rows stay pending |
| `EMAIL_GATEWAY_TOKEN` | unset | its bearer token, required with the URL |
| `HOST_LABEL` | unset | the machine's `host.name` in telemetry |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | OTLP base URL, for example `https://otel.example.com`; unset sends nothing |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `name=value` pairs separated by commas, values percent-encoded, sent with every export |
| `NOTE_RETENTION_DAYS` | unset | notes older than this are deleted nightly at 03:00 Europe/Berlin; unset, every note is kept |

Set `NODE_ENV=production` beside `APP_ENV=prod`: Elysia reads it to keep internals out of its own answers.

| Route | Token | Answer |
|-|-|-|
| `GET /health` | no | `{status, version, reasons}`, 503 `draining` |
| `POST /notes` | yes | 201, the note; `body` is JSON, 1 to 2000 characters |
| `GET /notes` | yes | the newest 100 |
| `GET /notes/:id` | yes | the note, or a 404 problem document |
| `GET /notes/events` | yes | an event stream: `ready`, then one `note` frame per new note |
| `GET /openapi.json` | yes | the OpenAPI 3.1 document of the routes above |

## Contract

- A route declares Elysia `t` schemas for what it takes and for every status it answers. Zod stays for the
  environment and rows.
- Every error is an RFC 9457 problem document, `application/problem+json` with `type`, `title`, `status` and
  `detail`. None carries schema internals, input or an error message.
- `openapi.json` in this folder is what `GET /openapi.json` answers. `make spec` rewrites it, and `make check`
  fails when it differs from the routes. Callers in other languages read this file; TypeScript in this repository
  uses Eden on the type `App`, imported in tests only.
- The document comes from `@elysia/openapi`'s generator, as Elysia 2's core makes none, through `checkContract` of
  `basalt-server/elysia`, which also fails a route with no 2xx schema and an error answer that is no problem
  document (`GET /health` 503 is the one listed exception). The plugin is not mounted, so no documentation page
  is served.

## Event stream

`GET /notes/events` is `sseResponse` of `basalt-server/elysia` over the feed; it stays open until the client leaves or the server drains, and drops a client that is 100
notes behind. Nothing is replayed: a client that reconnects reads `GET /notes`. The feed lives in the process,
so a second replica would announce only its own notes.

`test/stream.test.ts` is what a new Elysia 2 candidate has to pass before a server with such a route moves to
it. Two things it holds that Elysia does not do alone: `server.timeout(request, 0)`, or Bun cuts a stream that
is quiet for 10 s, and a first `ready` frame, because headers are sent with the first one. On 2.0.0-rc.5 the
response schema of a stream describes the whole frame (one for the data alone strips it), and `sseSchema`
of `basalt-server/elysia` types it as the stream so that Eden reads it as one.

Boot is environment, telemetry, migration, composition, listen, schedules; a failed step prints one line and exits
1. SIGTERM and SIGINT turn `/health` to 503, end the event streams, stop the listener, stop the scheduled job and
the job worker, close the pool, flush telemetry and exit 0; after 20 s the process exits 1 and names the step that
hung. All of that is `basalt-server/lifecycle`. The listener stays open while requests are in flight, at most 5 s,
so a probe reads the 503 instead of a refused connection.

## Outbox

`POST /notes` writes the note, an `outbox` row and a delivery job in one transaction. The job posts the row to
`<EMAIL_GATEWAY_URL><path>` with the bearer token and `Idempotency-Key: <row id>`; any 2xx marks it delivered.
Anything else is tried again after 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h and 24 h; the ninth failure marks
the row `failed`. Delivery is at least once, always under the same key, so the receiver has to know the key.
The one message today is email-gateway's `POST /fpp-daily-analytics` with fixed counters.

The row owns that schedule. The job queue (pg-boss, tables in schema `reference`) only runs a job again when its
handler threw (a minute later) or its process died (about 75 s later). A job nobody has worked is deleted after
a year; its row stays pending. A queue keeps the settings it was created with.

## Schedules

`src/jobs/` holds croner jobs, for work that may miss a run while the process is down; work that must survive a
restart goes through the `Jobs` port. A job takes a time zone, is started after the listener and stopped in the
drain. `protect` covers only the runs croner's own timer starts, not `trigger()`, so a job also keeps its own
single run.

## Layout and where each part came from

| Path | What | Taken from |
|-|-|-|
| `src/index.ts` | the only reader of `process.env`; boot steps and drain steps | free-planning-poker `apps/api/src/main.ts` |
| `src/env.ts` | the environment, parsed with Zod | free-planning-poker `apps/api/src/env.ts` |
| `src/telemetry.ts` | this app's call of `basalt-server/telemetry`; `compose.ts` takes `metrics` from it for the counter `outbox.attempts` | the package |
| `src/compose.ts` | composition: adapters, and what to release | free-planning-poker `apps/api/src/app/compose.ts` |
| `src/app.ts` | `createApp(deps)`: error answer, guard, routes, the type `App` | iris `server/src/app.ts` |
| `src/http/` | one route factory per resource, its schemas beside it; the only other place Elysia is imported | iris `server/src/http/` |
| `src/app.ts`, `src/env.ts` | the bearer guard, the request span and the token parser come from `basalt-server/elysia` | argo `apps/api/src/lib/auth-guard.ts`; spike S1 |
| `src/app/` | use cases over ports; no `status()` | iris |
| `basalt-server/lifecycle` `drainListener` | the listener's drain step | software-factory `apps/server/src/shutdown.ts` |
| `createFeed<Note>()` in `src/compose.ts` | new notes, told to the open streams | `basalt-server/elysia` (written here first) |
| `src/jobs/` | croner jobs | written here |
| `src/http/openapi.ts` | the document's route and what the contract check is told about this app | written here |
| `src/ports/` | one interface per dependency, fakes in `fakes.ts` | iris `server/src/ports/` |
| `src/adapters/` | the ports on Postgres, pg-boss and HTTP | iris `server/src/adapters/` |
| `src/app/delivery.ts` | the outbox, its delivery job, the backoff ladder and a root span per attempt on the row's trace | the ladder from email-gateway `src/db/jobs.ts` |
| `src/db/client.ts` | the Drizzle client and the migration lock | free-planning-poker `apps/api/src/db/client.ts` |
| `test/migrations.test.ts` | the drift test | free-planning-poker `apps/api/src/db/migrations.test.ts` |
| `basalt-server/test` | the test database, the smoke's server process, `freePort`, `until`, the manual clock, the recording `fetch`, the recorded telemetry | the package |

No classes, no container, and nothing happens at import except in `src/index.ts` (and the worker a test spawns).

A port with behaviour of its own has one contract suite that the fake and the adapter both run:
`test/support/jobs-contract.ts`.

## Tests

`make test` at the repository root. The database, the clock, the recorded `fetch` and the waits come from
`basalt-server/test`, which starts one private cluster per run and gives every test file a database of its own
(`packages/server/AGENTS.md` says what it needs on the host).

| Shape | File | Runs on |
|-|-|-|
| Unit | `test/notes.test.ts` and its neighbours | plain functions, time through a port |
| Route | `test/app.test.ts`, `test/eden.test.ts` | `createApp` on fakes, through `handle` or Eden |
| Stream | `test/stream.test.ts` | `createApp` on fakes behind a real listener |
| Store | `test/*.server.test.ts` | a database of the run's private cluster |
| Process smoke | `test/smoke.server.test.ts` | the entry file as a process (`startServerProcess`), on a test database |

## Migrations

Change `src/db/schema.ts`, then `bunx drizzle-kit generate` in this folder and commit `drizzle/`. The drift test
fails a schema change without one. `0000` was edited to `CREATE SCHEMA IF NOT EXISTS`, because the migrator
creates the schema for its journal first.
