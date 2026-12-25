# Migrating

One section per release a server has to act on, newest first. A server that runs without the packages starts at
"Adopting 1.0". Sections for releases older than the oldest installed one are removed; git has them.

## basalt-server 4.0.0: basalt-config 2.0.0, the Bun pin and Bun's own lint, format and type check

The peer is `basalt-config` `^2.0.0`. In one commit with `make check` green after it:

1. **basalt-config 2.0.0** first: "basalt-config 2.0.0: Bun 1.5.0 and a smaller pin table" below. `bun add -d -E basalt-config@2.0.0`, in every folder that has a lint config extending a `basalt-server` preset, not only the root.
2. **`config-direct`** (doctor): an oxlint config of the checked folder reaches a `basalt-server` preset, and that folder's `package.json` declares no `basalt-config`. The preset reads `../basalt-config/oxlint.json` beside itself, so a workspace member lints on a root's copy only until `bun lint` stops resolving it. Declare it in the member's `devDependencies`.
3. **Outage codes.** `isDatabaseUnavailable` counts `EHOSTUNREACH` and `ENETUNREACH` inside a SQL error: Bun 1.5.0 reports them where 1.4.5 said `ECONNREFUSED`. A server with its own list of codes adds both.
4. **`init`** reads Bun and `@types/bun` from `basalt-config`'s `toolPins.bun`, and writes no `oxfmt`. A server already generated keeps what it has; to take the new gate, change its `Makefile` steps to `bun fmt --no-script --check`, `bun lint --no-script --type-aware --deny-warnings` and `bun check --no-script` (the Effect lint stays `effect-tsgo oxlint`), and drop `oxfmt` from `devDependencies` if `bun fmt` takes the formatting. Keep `oxfmt.config.ts`.

## basalt-server 3.5.0: error messages in log records

`loggingLayer` sends a failure's message as it is. A server whose messages may hold what a user typed passes `logRecordProcessors: [dropLogErrorMessages]` (`basalt-server/telemetry`) to `startTelemetry`, and logs a cause or an `error` attribute rather than the message in the text (`src/telemetry/SIGNALS.md` says what is covered).

The lifecycle's records no longer hold the message in the body: `boot failed at "<step>"`, `uncaughtException`, `drain: step "<name>" failed`. It is in `exception.message`; a search that matched it in the body moves there. The console lines are unchanged.

## basalt-server 3.4.0: database spans are named by their statement

A statement's span used to be named by the database (`postgres` or the `db.namespace`), so every statement of a server grouped as one operation. It is now named by `db.query.summary`, `SELECT notes` or `INSERT shipping_details SELECT orders`, and carries `db.operation.name`; `db.query.text` is unchanged. A dashboard or alert that groups or filters by `SpanName` equal to the database name moves to `db.system.name` (or `db.namespace`) for the database and to the new names or `db.operation.name` for the statement. A transaction control (`BEGIN`, `COMMIT`) keeps its name.

## basalt-server 3.4.0: three telemetry doctor rules

`basalt-server doctor` has three more findings, each for a part the package ships that a server wrote for itself. A server may allow each with a reason; none fails an install.

1. **`effect-logging`**: a file imports `tracingLayer` from `basalt-server/effect/tracing` and no file imports `loggingLayer`, so `Effect.log` stays on the console and its records carry no trace id. Provide `loggingLayer` beside `tracingLayer` (`Layer.provideMerge(loggingLayer)`). Tests are not read. From 3.5.0, `logRecordProcessors: [dropLogErrorMessages]` on `startTelemetry` keeps error messages out of those records; a server whose messages may hold data passes it in the same change.
2. **`local-request-span`**: a span of your own with kind SERVER (`kind: SpanKind.SERVER`, a kind table with `server: SpanKind.SERVER`). One that starts after the handler ran makes every server span a root. Use `requestSpan` from `basalt-server/elysia`, first on the app, so the handler's spans and logs are its children. Test files are not read.
3. **`local-logger`**: a severity table of your own (`info: SeverityNumber.INFO`, or `SeverityNumber.INFO, 'INFO'` passed beside its text). Use `createLog` from `basalt-server/telemetry`: it writes the console line and the record. A single record emit with `severityNumber` is no finding; test files are not read.

A server that keeps its own writes the allow in `package.json`, with the reason, and with `paths` for only some files:

```json
{ "basaltServer": { "doctor": { "allow": { "local-request-span": "<reason>" } } } }
```

## basalt-server 3.4.0: the pool ends an idle transaction after 60 s

`databaseLayer` and `poolLayer` now start each connection with `idle_in_transaction_session_timeout` at 60 s, since a deadline around `Transactions.run` does not end a BEGIN, COMMIT or ROLLBACK that gets no answer (`src/effect/EFFECT.md`, "Transactions and time limits"). A server that holds a transaction open longer than a minute between statements passes its own value in `startupParameters`; `statement_timeout` stays yours to set.

## basalt-server 3.4.0: HttpClientLive retries only what is safe to send twice

`HttpClientLive` used to send any request up to three times on a 5xx or a transport error, so a POST the upstream had
committed before the connection broke could run twice. Now only GET, HEAD, OPTIONS, PUT and DELETE are retried, and a
POST or PATCH that carries an `idempotency-key` header; any other request runs once. The rate limiter's handling of a
429 and the circuit breaker are unchanged, for every method.

1. **Find the writing calls** that went through the client: `rg 'HttpClientRequest\.(post|patch)'` in the files that use
   `ResilientHttpClient` or `HttpClientLive`.
2. **A write the upstream de-duplicates** sends `HttpClientRequest.setHeader('idempotency-key', id)` with an id that is
   the same on each attempt: it is retried as before.
3. **A call that writes nothing** (a POST that only asks) sets `retryNonIdempotent: true` on its `HttpClientLive`, which
   restores the old behaviour for every method of that client. A client with `retries: 0` needs nothing.

## Strict level: basalt-server 3.1.0

`basaltServer.strict` in `package.json` says how strict a server is, and doctor proves it. Nothing is required: absent
asks for nothing. 3.1.0 is the first release that carries it (from below 3.0.0, take that section first). A server from
`init` of that release starts strict. The flags, their cost as measured and the fix for a site are in
`node_modules/basalt-server/src/doctor/FLAGS.md`.

1. **Read the line.** Every doctor run ends with one, say
   `strict: 0 of 5 on, missing: exactOptionalPropertyTypes, …`. "On" means declared and in effect: a flag your config
   already meets counts once you declare it.
2. **One flag a commit**, in the order of `FLAGS.md`: set the option or rule, fix the sites, declare it, `make check`.

   ```json
   { "basaltServer": { "strict": { "exactOptionalPropertyTypes": true } } }
   ```

3. **Write an allow for a flag you hold off**: a reason that says what is left and why it waits. Declare the flag in the
   same edit, or the allow suppresses nothing and is a finding.

   ```json
   {
     "basaltServer": {
       "strict": { "exactOptionalPropertyTypes": true, "effect": true },
       "doctor": { "allow": { "strict:effect": "124 findings in src/app: the rest of the Effect move" } }
     }
   }
   ```

4. **End at `"strict": true`.** Every flag is on or allowed, the allows stay, and a flag a later major adds is asked
   for without an edit. The line then reads, say, `strict: 3 of 5 on, missing: effect, no-unsafe-type-assertion, allowed:
   effect, no-unsafe-type-assertion`. With nothing allowed, the two presets (`FLAGS.md`) may replace the single settings.

## basalt-server 3.0.0: the telemetry packages are yours to declare

`basalt-server` now depends on `@opentelemetry/api` only. The OpenTelemetry SDK, its exporters and `typebox` are optional
peers, exact in `basalt-server/versions.json`: a project declares what the entries it imports load, and installs no more.

| Entry | Declare beside `basalt-server` |
|-|-|
| `basalt-server/telemetry` | every `@opentelemetry/*` package of `versions.json` |
| `basalt-server/test` | `@opentelemetry/context-async-hooks`, `core`, `sdk-logs`, `sdk-metrics`, `sdk-trace` |
| `basalt-server/elysia` | `elysia` and `typebox` (a server on Elysia 2 declares both already) |
| `basalt-server/effect/tracing` | `effect`, `@effect/opentelemetry`, `@opentelemetry/sdk-logs`, `@opentelemetry/resources`; add `@opentelemetry/api` where your code imports it |
| `effect`, `process`, `lifecycle`, `env`, `sqlite`, `tokens`, `test/*` | nothing new |

- A server (it calls `startTelemetry`) runs this after the upgrade, then `make check`. It changes no code:

  ```sh
  bun add --exact $(jq -r 'to_entries[] | select(.key | startswith("@opentelemetry/")) | "\(.key)@\(.value)"' node_modules/basalt-server/versions.json)
  ```

- A caller with its own SDK that imports `basalt-server/effect/tracing` only keeps its own versions of the two
  `@opentelemetry/*` peers; Bun warns where one differs from the pin.
- Doctor's `pin` now covers these packages and `typebox`: another version, or a range, is a finding.

## basalt-server 2.0.0: tracingLayer moves

`basalt-server/effect` now needs `effect` and `elysia` only.

- A server that uses `tracingLayer` changes the import: `import { tracingLayer } from 'basalt-server/effect/tracing'`. It
  keeps `@effect/opentelemetry`.
- A server that never used `tracingLayer` changes no code and no longer needs `@effect/opentelemetry`.
- A server on the Effect lint takes `@effect/tsgo`, `oxlint` and `oxlint-tsgolint` as the set of `effect-tools.json`: the
  older set (tsgo 0.74.1 with oxlint 1.95.0) is dropped, and doctor's `effect-tools` names a server still on it.

## Effect services: basalt-server 1.13.0

A server whose service code is hand-written I/O (its own `fetch` with retries, a pool, a transaction helper, a `ManagedRuntime` it builds and disposes itself) moves in step 11 of "Adopting 1.0" below, one commit per part. A server that has no Effect needs nothing. Doctor's rules `effect-preset`, `effect-layout` and `effect-tools`, and its `pin` check of the Effect family (`effect`, `@effect/*`, `drizzle-orm`), run only on a server that declares `effect`.

## Elysia 2: from basalt-server 1.8.0

A server on Elysia 1.4 moves to the release candidate that `packages/server/versions.json` names, never to 2.0.0 final (it has no
date). Read this section once, then work through it in order. Elysia's own notes describe the newest release candidate, not the one
in `versions.json`: read each against that version.

### 1. When

- Take the candidate `versions.json` names on `master` the day you start, as exact pins. Never `@rc`, `@next` or a range:
  `latest` is the 1.4 line, and the `rc` tag on npm runs ahead of `versions.json`.
- Take it only after the reference app has run it for seven days (`AGENTS.md`, "Deploy"). `git log -S'<elysia version>'
  --format=%cI -- packages/server/versions.json` names the day the reference app took it.
- A version inside your own release-age hold fails to install: wait for the hold, do not exclude `elysia`.

### 2. The steps

`make check` is green after each commit. The pin does not typecheck on its own, so commit (b) holds the pins, the renames and the
fixes of part 3.

- **(a) `basalt-server` to its newest release first** (`npm view basalt-server version`; read the sections above for each
  release between yours and it). Its peer is the pinned Elysia: until the pins match, doctor's `pin` allow keeps the check green.
- **(b) The move, one commit.**
   1. Pin `elysia` and `@elysia/openapi` to `node_modules/basalt-server/versions.json`, exactly, in `dependencies`. A
      server with no OpenAPI document leaves `@elysia/openapi` out: only `openApiDocument` and `checkContract` load it.
      Elysia 2 takes `typebox`, `exact-mirror` and `openapi-types` as peers, with minimum
      ranges only: pin the versions `bun install` names, exactly (the pilot: typebox 1.4.7, exact-mirror 1.2.8, openapi-types 12.1.3).
   2. Delete the `pin` allow from `basaltServer.doctor.allow` (and the `doctor` and `basaltServer` objects, once empty): an
      allow that suppresses nothing is a finding, and the pin finding is gone with step 1.
  3. Rename the plugin packages, in `package.json` and in every import:

     | Elysia 1 | Elysia 2 |
     |-|-|
     | `@elysiajs/openapi` | `@elysia/openapi` |
     | `@elysiajs/eden` | `@elysia/eden` |
     | `@elysiajs/cors` | `@elysia/cors` |
     | `@elysiajs/static` | `@elysia/static` |

     Only `@elysia/openapi` is in `versions.json`. Each other one has an `rc` tag on npm: `npm view @elysia/<name> dist-tags.rc`,
     then pin that version exactly, never one remembered from here. Its peer is `elysia >= 2.0.0-rc.0`. A plugin that is not in the
     table (`npm view @elysia/<name> dist-tags` shows no `rc`) is a break the guide lacks: part 5.

     Then `rg '@elysiajs/'` over the source finds nothing. An import left on an old name does not always fail as TS2307: in a git
     worktree under a checkout that still has the 1.x packages installed, it resolves from that checkout's `node_modules`, and
     `.use(openapi(...))` fails as TS2769 (lint: `no-unsafe-class-instance-assignment`).
  4. Do not take `@elysia/opentelemetry`: it cannot drop the URL, the query, the user agent or the client address (part 3).
     Replace the OpenTelemetry plugin of Elysia 1 with `requestSpan` from `basalt-server/elysia`, first in the chain, and delete
     any span processor that scrubbed what the plugin recorded: `requestSpan` records method, route, status code and, on a 5xx, `error.type` (the name of a thrown error, its class name where the name is only "Error", else the status code) only.
  5. Fix the breaks of part 3 that your code meets.
- **(c) Step 5 of "Adopting 1.0"**, one commit for each part it names: `bearer`, `requestSpan` (if not done in b), `sseResponse`,
  `createFeed`, `sseSchema`, `checkContract`. The guard stays in `onRequest` and refuses with a `Response`. A cookie session is `bearer`'s `authenticate`; any other guard is written the same way: part 3.
- **(d) The repo's own hold on Elysia 2**: delete the `elysia` entry of `hygiene.holds` in `project.yaml`, if it has one. Where
  the repo's docs copy the pinned version, point them at `versions.json` instead of copying it again. Rewrite each doc that describes the 1.x guard or its wiring (grep for the 1.x plugin names).

### 3. The known breaks

Found by the moves and spikes of this estate (the pilot ran `elysia` 2.0.0-rc.5 with `@elysia/openapi` 2.0.0-rc.1):

| Break | What to do | Source |
|-|-|-|
| An `Error` or `HTTPError` returned from `onRequest` answers 500 and skips `onError`. A returned `Response`, a returned `status()` and a thrown error answer their own status. Elysia's error page says a returned `Error` answers at its own status: in `onRequest` on rc.5 it does not. Upstream [elysia#2038](https://github.com/elysiajs/elysia/pull/2038) was open on 2026-12-06 | Refuse with a `Response` or `status()`. Never move the guard to `onTransform`: there a returned refusal runs the handler, an unknown path answers 404 and a broken body 400. Pin both in a test (the handler does not run, an unknown path answers 401) and repeat the item on each new candidate | `docs/spikes/s1.md`, item 7; `packages/server/src/elysia/bearer.ts` |
| The official OpenTelemetry plugin records `url.full`, `url.path`, `url.query`, `user_agent.original`, `client.address` (from `x-forwarded-for`), `http.request.id` and exception messages; no option turns that off. It also records 200 for a returned `Response` of another status and names a refused request `Root` | `requestSpan`. A server that kept the plugin had to scrub bodies, headers, address and query in a span processor | `docs/spikes/s1.md`, item 8; free-planning-poker commits `6249b83c` (the scrubber) and `d76a484f` (the move, which allows `@elysia/eden` only) |
| Elysia 2's core makes no OpenAPI document | `@elysia/openapi` makes it; `checkContract` compares it with the committed file. A changed route needs the file rewritten in the same commit (`write: true`, or the server's own `scripts/openapi.ts`) | `apps/reference/README.md`; email-gateway commit `4159f5e`, `apps/mail-core/src/http/openapi.ts` |
| Elysia answers its own error body, which names the message and the schema outside production | One `onError` that answers the server's problem document (`problemResponse` from `basalt-server/elysia`); a handler returns `problem(status, { type, title, detail })` from `elysia` where it returned `status()`, so the route's response schema and Eden see it | email-gateway commit `4159f5e`, `apps/mail-core/src/http/problem.ts`, `src/app.ts`; the hub server's move, commit `9bfd1e7` |
| A stream's response schema must describe the whole frame: a schema for the data alone strips it (rc.5). Bun closes a connection that is quiet for 10 s, and headers go out with the first frame | `sseSchema` types the stream for Eden; `server?.timeout(request, 0)` in the route; a first `ready` frame (`src/elysia/STREAMS.md`) | `apps/reference/README.md`, "Event stream"; `apps/reference/test/stream.test.ts`; the hub server's move, commit `9bfd1e7`, `src/http/events.ts` |
| rc.6 changes when a `derive`d value is disposed on a generator route | A server with a stream route runs `test/stream.test.ts` of the reference app on each candidate: the value stays usable after the first `yield` and is released after the last | `apps/reference/test/stream.test.ts`, commit `1ebfb9e` |
| `websocket()` is an opt-in plugin (`elysia/websocket`), `.ws()` takes `(path, options, handler)`, and on the bake-off Elysia's socket was slower than Bun's native handler, parsed a JSON text frame before the handler, ran `beforeHandle` at the upgrade and on every message, and closed a socket with 256 frames in flight with 1013 | A server with sockets reads the evidence before it chooses. The estate's one server with rooms serves them on `Bun.serve`'s native handler beside Elysia's fetch and drains them with `drainSockets` | free-planning-poker `docs/v9/evidence/transport.md`, commit `ba598a6e` |
| A cookie-session guard is `bearer` with its `authenticate` hook (sync or async, reading headers only; `{ caller, headers }` hands back a `Set-Cookie`); on a release without it, an `onRequest` guard with a public-path list, refusing with a `Response`. An unknown `/api` path answers 401, because the guard runs first. A guard over one subtree only (an SPA shell beside `/api`) is `guardedPrefixes`; on a release without it, keep the local guard | Step 5; the guard test (part 4, item 4) pins the unknown path | Pilot move, commit `486d584` |
| A `Response` returned from `onRequest` leaves `set.status` and `responseValue` unset: an `onAfterResponse` access log records 200 for a 401 | `bearer` sets it; set `set.status` in a guard of your own; an access log reads `responseValue.status` when the value is a `Response` | Pilot move, commit `486d584` |
| A `GET` route no longer answers `HEAD`: 404, `/health` included | `.use(autoHead())` from `elysia/auto-head`, with any `onRequest` guard in front of it kept sync (the next row says why) | Pilot move, commit `486d584` |
| `autoHead` on rc.5 answers `content-length: 0` for a JSON route's `HEAD`, and drops the type and length of a `Bun.file` response | Set `content-type` and `content-length` on the file response yourself; JSON routes need nothing | Pilot move, commit `486d584` |
| `autoHead()` behind an async `onRequest` answers 500 to a route's first request (`undefined is not an object (evaluating 'this.compiled[index]')`), in Elysia's own error body, past `onError`; the second request answers 200. Shutterflow saw it on rc.5 with a `POST` whose guard awaited `request.clone().text()`. Not reproduced here on rc.5 or rc.7 (Bun 1.4.5, in-process and over a socket) | A sync guard is safe. Otherwise test the first request of each route, not only the second, before the move | shutterflow move of origin-gateway and key-broker (basalt-server 1.11.0); scratch repro, not committed |
| Until `await app.modules` resolves, `autoHead()` answers 404 to every route of that app, through `app.handle` and `fetch` alike. A test or a boot that sends a request right after composing sees 404s | Await `app.modules` before `listen` or `handle`. Not reproduced here on rc.5: a GET answered 200 through `app.handle` straight after composing | shutterflow move (basalt-server 1.11.0); scratch repro, not committed |
| `file()` sends `application/javascript` with no charset and `Content-Disposition: filename="..."` with no type | Return `new Response(Bun.file(path))` | Pilot move, commit `486d584` |
| `typeof schema.static` is gone (TS2339) | `Static<typeof schema>` from `typebox` | Pilot move, commit `486d584` |
| Query lists: Zod reads a repeated key as its last value (`?a=1&a=2` gives `"2"`), keeps `?a=1,2` as one string, and answers `?s=x&s=y` with 200. Only a TypeBox schema tells the 2.x parser which keys are arrays | Declare a query whose key may repeat in TypeBox: `t.Union([t.String(), t.Array(t.String())])`. Pin `?a=1&a=2` to `["1","2"]` in a test | argo `1c27c24c`, `apps/api/src/lib/query-lists.ts`; reproduced on rc.5 |
| A wildcard param is percent-decoded: `/w/*` with `/w/a%3Fb=1` gives `params['*']` `a?b=1`; `%23` gives `#` and `%2e` gives `.`. A relay that forwards the rest as it came now forwards a query string or a dot (`%2F` stays encoded) | Treat `params['*']` as decoded. Forward it per segment through `encodeURIComponent`, and refuse a `.` or `..` segment | argo `1c27c24c`, `apps/api/src/lib/route-pattern.ts`; reproduced on rc.5 |
| `context.route` is unset for a static route (`/static` gives `null`); it is set for `/:x` and `*` routes | Name spans and logs by `route ?? path`. `basalt-server`'s `requestSpan` already does | argo `1c27c24c`, `apps/api/src/lib/request-span.ts`; reproduced on rc.5 |
| `@elysia/cors` 2.0.0-rc.1 defaults `credentials` to `false`: no `access-control-allow-credentials` header | Pass `credentials: true` where the browser sends credentials (`cors({ credentials: true })` sends `true`) | argo `1c27c24c`, `apps/api/src/app.ts`; reproduced on rc.5 |
| A handler typed `any` (`as any`, `Promise<any>`) puts `default` into the route's response type: Eden's `data` becomes `"" \| {} \| null` | Return a typed value. `as never` also avoids it (Eden's `data` is `unknown`) | reproduced on rc.5 with `tsc` and `@elysia/eden` rc.1 |
| `@elysia/eden` 2 puts an object error body into `EdenFetchError.message` as JSON (`{"message":"bad"}`), and encodes a path param once: a `/` reaches the handler as `%2F` | Read a failed body from `error.value`, not `message`. Pass the raw path value to Eden, which encodes it | reproduced on rc.5 with `@elysia/eden` rc.1 |
| A response that breaks its `response` schema answers 500 (`detail: "must be string"`), where 1.4 answered 422 | Return what the schema says. A contract test calls each route with valid input and pins its status | argo `1c27c24c`; reproduced on rc.5 |
| `autoHead()` adds HEAD twins to `app.routes` only after `await app.modules`. `@elysia/openapi` then lists a `head` operation for every GET (either `use` order) unless `exclude: { methods: ['options', 'head'] }` | Pass that `exclude` to `openapi()`. A boot or script that compiles the document by hand awaits `app.modules` first | argo `1c27c24c`, `apps/api/src/app.ts`; reproduced on rc.5 |
| The config `abortSignal` defaults to `true`: when a request's signal aborts, the handler's `Response` is replaced by an empty 200 and its body stream is not cancelled, so a server that streams or counts slots per client leaks them. Not reproduced here: on rc.5 and rc.7 a streamed body's `cancel()` runs on disconnect with `abortSignal` on and off | `new Elysia({ abortSignal: false })` on the instance you `listen` (a nested plugin's setting does nothing), where a stream or a slot count depends on it; a test that a disconnected stream is cancelled, on each candidate | shutterflow move (basalt-server 1.11.0), gateway commit `3fe6f89c`; scratch repro, not committed |
| An unread content type (`text/plain` to a route with a body schema) is thrown as status 415, an `ElysiaStatus` and not an `Error`, and a broken or empty JSON body as `ParseError`. A catch-all `onError` that handles `ValidationError` and `NotFound` only answers 500 to both | Branch on `ParseError` and on the 415 status in `onError`; pin a `text/plain` POST and an empty JSON body to a `t.Object` route in a test | shutterflow move (basalt-server 1.11.0) |
| A Bun workspace where one server stays on Elysia 1.4: bun nests Elysia 2 under `apps/<name>/node_modules`. A Dockerfile that installs with `--linker=hoisted --filter` and copies only `/app/node_modules` builds an image that cannot resolve `elysia` | Copy `apps/<name>/node_modules` into the image too | shutterflow move (basalt-server 1.11.0) |
| In the same workspace bun gives `basalt-server` two copies, one per Elysia peer, and one `oxlint` run over both servers' configs fails: `Plugin name 'basalt-server' is already registered` | Lint the lagging server in a run of its own | shutterflow move (basalt-server 1.11.0) |

Listed by Elysia ([the Elysia 2 skill](https://next.elysiajs.com/.well-known/agent-skills/elysia-2/SKILL.md), read 2026-12-06): search
your code for each.

- A verb method takes its options before the handler: `.get(path, { response }, handler)`; a route with no options is unchanged.
- Lifecycle methods keep their `on` prefix (`onRequest`, `onError`); hook keys in options are bare (`beforeHandle`). The beta notes
  say they were renamed: the release candidate reverted that, so ignore the beta post.
- `onError(ErrorClass, fn)` maps a class; `error.code` is gone, dispatch with `instanceof`. `NotFoundError` is `NotFound`.
- `resolve` is gone: `derive`. The `'scoped'` scope is `'plugin'`, passed first: `.as('plugin')`, `.guard('plugin', fn)`;
  `.decorate('override', ...)` and `.state('override', ...)` take their mode first. `.as('scoped')` still typechecks on rc.5 and warns only at runtime: grep for it.
- `.guard()` and `.group()` override an inherited schema; `schema: 'merge'` keeps the guard's schema and the route's both.
- `.macro()` takes the object form only.
- TypeBox is 1.x: `t.Transform` is `t.Codec`; `t.Recursive`, `t.Not` and `t.RegExp` are gone.
- A bodyless GET or HEAD runs no `parse` hook. A 422 no longer echoes a body over 4 KB. A returned `Response` goes out by
  reference when `set` is untouched: build a fresh one per request. `file-type` is no longer shipped (`setFileTypeDetector`).
- Elysia ships a codemod (`bunx @elysia/codemod@latest`). Nobody here has run it, and the beta notes it was announced with asked for
  the renames that the release candidate reverted: read its diff line by line, or leave it.

### 4. How to prove a move

1. `make check`: format, lint with the preset, `tsc`, doctor, the contract test and the coverage floor, all green.
2. `bunx --no-install basalt-server doctor .` exits 0, with no `pin` finding and no allow left.
3. The contract check passes against a regenerated OpenAPI file, and you read the diff of the file: every change is accounted
   for, and a route that lost a response schema is a break.
4. The guard test passes: a refused request never runs its handler, an unknown path answers 401.
5. The process smoke (`startServerProcess`) boots, answers `/health`, and exits 0 on SIGTERM after the drain.
6. After the deploy, the server's own verify (`make verify`) reads the new sha live.
7. One day of spans, read in the collector: one server span for each request, named `{METHOD} {route}`, three attribute keys,
   no URL, query, user agent or client address on any, status Error from a 500 only, and no span named `Root`.

A server with no OpenAPI document and no telemetry has no contract diff (item 3) and no spans (item 7). Its proof is an HTTP diff: before the bump, record the status, headers, body and access-log line of every route (also `HEAD`, `OPTIONS`, an unauthenticated call and a broken body) on the 1.x server; after it, diff the same record on the 2.x server. The pilot's `HEAD`, `file()` and log breaks showed up only there: typecheck and the test suite were green with them.

### 5. A break this guide lacks

File it on `basalt-server` with a reproduction: the smallest route or test that fails, the Elysia version, and the line of Elysia's
notes it contradicts. A fix local to the server (a patched package, a copy of the guard, a pin that differs) is not a move; the
guide gets the break, then every server takes it from there.

## basalt-config 1.1.0: the two flags

basalt-config 1.1.0 leaves `noPropertyAccessFromIndexSignature` and `exactOptionalPropertyTypes` out of its
`tsconfig.base.json`. A server written under 1.0.0 with both flags on keeps them: before the bump, add them to its own
`compilerOptions` in a commit of its own, with `make check` green:

```json
"compilerOptions": {
  "noPropertyAccessFromIndexSignature": true,
  "exactOptionalPropertyTypes": true
}
```

The snippet restores the 1.0.0 behaviour, so the code needs no change. Without it, the bumped server fails typecheck with
TS2322, TS2345 or TS2769 around optional properties and index reads (`process.env.X`). A server that never had both
flags on skips this step.

## basalt-config 2.0.0: Bun 1.5.0 and a smaller pin table

basalt-config 2.0.0 pins Bun 1.5.0 and compares a tool only where the repo declares it. Per repo, in one commit with
`make check` green after it:

1. **Bun.** `packageManager` is `bun@1.5.0` and `@types/bun` is 1.5.0. Both are younger than the seven-day cooldown until
   2026-12-26: `bun add -d -E @types/bun@1.5.0 --minimum-release-age-excludes=@types/bun,bun-types`, per command and
   never in `bunfig.toml`. A pipeline or a Dockerfile that names the Bun version moves with it.
2. **`basalt-config` as a direct `devDependency`** beside every config that extends one of its presets, at 2.0.0.
3. **The tools.** `oxfmt` and `oxlint-tsgolint` are no pins of the base any more: a repo may keep, move or drop either
   (the pin compare no longer names them). `oxlint` and `typescript` stay at the versions in the README's table.
4. **`unicorn/no-invalid-fetch-options` is off in the base** (README, "Off for Bun 1.5.0"): delete a local switch or a
   disable comment that works around Bun 1.5.0's report on a `GET` with `body: undefined`.

A repo that does not declare Bun (no `bun@` `packageManager`, no `@types/bun`) is not compared on it.

## Adopting 1.0

`basalt-server` and `basalt-config` both start at 1.0.0. A server takes them in this order, one commit per step, with
`make check` green after each. Steps 3 and 4 are one commit.

This file describes the newest source, which can be ahead of the release you installed. What your version holds is in
`node_modules/basalt-server/AGENTS.md`: read that one, not a checkout of this repo.

1. **Install both, exactly pinned.** Before installing, add both packages to `minimumReleaseAgeExcludes` under `[install]`
   in the server's `bunfig.toml` (preserve any existing exclusions):

   ```toml
   [install]
   minimumReleaseAgeExcludes = ["basalt-config", "basalt-server"]
   ```

   Both are published by the owner's own pipeline, so the release-age hold need not delay their adoption. Then run
   `bun add basalt-server basalt-config --exact`, and the OpenTelemetry packages at the pinned versions
   (`typebox` comes with Elysia, step 10):

   ```sh
   bun add --exact $(jq -r 'to_entries[] | select(.key | startswith("@opentelemetry/")) | "\(.key)@\(.value)"' node_modules/basalt-server/versions.json)
   ```

   Also declare the tools
   `basalt-config` names (oxlint, typescript, and Bun as `packageManager` and `@types/bun`) in `devDependencies` at its versions, and run its
   pin compare in `make check` (`bun node_modules/basalt-config/src/pins.ts`). A dead-code gate fails an installed
   package that nothing imports yet (`basalt-server` is first imported in step 3): there, commit steps 1 to 4 together.
2. **Extend by path, copy nothing.** `.oxlintrc.json`, the format keys and `tsconfig` extend the files in
   `node_modules/basalt-config`; the lint preset is `./node_modules/basalt-server/oxlint.json`. A repo that also holds
   a basalt-ui client keeps two lint configs: the server's, beside its `package.json`, extends
   `basalt-server/oxlint.json`; the client's extends basalt-ui's preset (3.0's presets include `basalt-config`'s). One
   config that extends both loads (basalt-ui 3.0 sets no `no-restricted-imports`), but the server's rules then reach the client's files and ban Eden
   (`@elysiajs/eden`) and `console` there.
3. **Boot order** (one commit with step 4: `createLifecycle` takes SIGTERM and SIGINT as soon as it is called, so this
   step alone leaves a commit without your drain). In the entry file (`src/index.ts`) call
   `createLifecycle({ version })` first. Then boot in this order, each step in
   `lifecycle.boot(name, fn)`: environment, telemetry (`startTelemetry` from `basalt-server/telemetry`, called once right
   after the environment is parsed), migrations, composition, the listener, schedules. Delete the server's own
   OpenTelemetry setup. A module that reads the environment when it is imported (`export const env = parseEnv()`) loads
   with a dynamic `import()` inside the boot step that needs it, so it reads the environment only after the environment
   step has parsed it. A server still on Elysia 1 cannot import
   `basalt-server/elysia` (it does not typecheck on Elysia 1): it keeps its own request span until its Elysia 2 move, and
   step 5 waits for that move.
4. **The drain.** Register the steps with `lifecycle.onDrain(name, fn)` in drain order: event streams, the listener
   (`drainListener(server)` from `basalt-server/lifecycle`: wait for requests in flight, then `stop`; a WebSocket server drains its sockets first with `drainSockets`, see `AGENTS.md`, Lifecycle), what composition
   opened, and `telemetry.shutdown()` last. Give the supervisor 30 s; the deadline is 20 s, plus up to 1 s for the `last` steps. `/health` is `healthRoutes(lifecycle.health)` of `basalt-server/elysia` on Elysia 2, else it answers `lifecycle.health.response()`.
   With the steps registered, delete the server's own `process.on`, `process.exit` and signal handling.
5. **Elysia parts.** Replace a local bearer guard, request span or event-stream helper with `bearer`, `requestSpan` and
   `sseResponse` from `basalt-server/elysia`, and call `checkContract` from a test against the committed OpenAPI file.
6. **Lint preset.** Extend `basalt-server/oxlint.json`, run `oxlint --type-aware --deny-warnings`, and move Elysia
   imports into `src/app.ts` and `src/http/`. An edge folder with another name restates the telemetry ban in its own
   override (the package's `AGENTS.md`, "Lint").
   The preset's `no-console` exempts only `**/src/index.ts`, `**/src/main.ts` (the entry `init` writes) and `scripts/`. That stays: where a server's logger is
   `console` itself (each line stamped and exported), turn the rule off for its source beside `extends`:
   `{ "overrides": [{ "files": ["src/**"], "rules": { "no-console": "off" } }] }`.
7. **Test kit.** Replace a local port finder, clock, wait helper or Postgres starter with `basalt-server/test`, and a
   process smoke's own spawn with its `startServerProcess` and `runServerProcess`. It
   needs the PostgreSQL 16+ server binaries on the host. With `basalt-server` 1.4.0 or earlier, `tsc` also needs
   `ES2023` in `lib` here (`test-kit/postgres.ts` calls `toSorted`).
8. **Doctor in `make check`.** `bunx --no-install basalt-server doctor .` (in a workspace, see below). A deliberate exception goes into
   `package.json` under `basaltServer.doctor.allow` with its reason, and with `paths` when only some files need it (`packages/server/AGENTS.md`, "Doctor").
9. **Coverage floor.** In `bunfig.toml` under `[test]` (in a workspace, see below): `coverage = true`, `coverageReporter = ["text", "lcov"]`,
   `coverageSkipTestFiles = true` and a per-file `coverageThreshold` of `lines` and `functions`. A threshold is a fraction
   of 1, not a percent: `0.9` is 90 %, while the text report prints percents. The first floor is each column's lowest file
   converted to that unit (its percent divided by 100), rounded down to two decimals, e.g. 1.449 % becomes `0.01`; it only
   rises. A file under its floor makes `bun test` exit 1 with no message, so read the lowest file's percent first.
   An existing server often has a file that tests load and never call, which puts the first floor at `0.0`; it then holds
   nothing, and Bun has no total floor. List such files in `coveragePathIgnorePatterns`, each with a comment, take the floor
   from the rest, and drop an entry once a test reaches its file.
   A floor judges one run. With split test tiers, a file only one tier calls reads low in the others: give each tier a
   floor (a config file per tier with its own `[test]` block, `bun --config=bunfig.server.toml test`), or write each
   tier's `lcov.info` to its own `--coverage-dir` and have your gate merge them and check the floor (Bun does neither).
10. **`versions.json` and the Elysia pin.** Pin `elysia`, and `@elysia/openapi` on a server with an OpenAPI document, to the
    versions in `basalt-server/versions.json`, in `dependencies`, as exact versions. One copy of Elysia a server; doctor fails a
    server whose pin differs.

11. **Effect services.** One commit per part, `make check` green after each; `src/effect/EFFECT.md` of the package has the API.
    1. **Pins.** `effect`, `@effect/opentelemetry` (for `basalt-server/effect/tracing`, beside `@opentelemetry/sdk-logs` and `@opentelemetry/resources`), `@effect/sql-pg` and `drizzle-orm` (for `basalt-server/effect/db`) exactly as `basalt-server/versions.json` names them, every `@effect/*` package at the version of `effect`; `@effect/tsgo`, `oxlint` and `oxlint-tsgolint` as one set of `effect-tools.json` in the package. Doctor's `pin` and `effect-tools` name a mismatch.
    2. **Layout.** `src/http` is Elysia, `src/services` Effect, `src/core` neither; only `src/index.ts` reads `process.env`. Another layout goes into `package.json` as `"basaltServer": { "layout": { "services": ["src/db"], "core": "src/domain" } }` (keys `edge`, `services`, `core`).
    3. **The runtime.** Replace the `ManagedRuntime` the entry file builds and its dispose step with `bootRuntime(lifecycle, layer)`, after the drain steps that must run first (event streams, the listener), and add `tracingLayer` of `basalt-server/effect/tracing` to the layer so Effect spans nest under `requestSpan`.
    4. **The edge.** Replace the local runner with `runner(runtime)` and the local error mapping with `createErrorProblem<AppError>({ Tag: document })`: a tagged error without a document does not compile.
    5. **The database.** `databaseLayer` and `migrateOnStart` from `basalt-server/effect/db` for the pool, Drizzle's Effect driver, `Transactions` and the migration lock; `withLibpqDefaults` from `basalt-server/effect/libpq` where `DATABASE_URL` leaves out what `PGHOST`, `PGPORT` and `PGUSER` name.
    6. **Calls to other services.** `HttpClientLive({ key })` replaces a hand-written `fetch` with retries; services use `ResilientHttpClient`. An agent, LLM or Hermes call gets no `Effect.timeout`. An upstream whose 5xx answers are expected takes `toleratedStatus` (its span is no error), a client whose errors name a URL with a credential takes `sanitizeError`, and a streamed body takes `idleTimeout`: `src/effect/EFFECT.md`, "Client spans".
    7. **Tests.** `memoryTransactions`, `onCommit` and `testRuntime` from `basalt-server/test/effect` replace a local fake transaction and a hand-built `TestClock` runtime; delete the local copies.
    8. **Lint.** A config for the Effect lint that extends `@effect/tsgo/oxlint-presets/recommended.json` and `basalt-server/oxlint-effect.json` (`src/effect/EFFECT.md`), run as `effect-tsgo oxlint --type-aware --deny-warnings -c <config> src` in `make check`. Fix what it names in `src/services`; `try`, `fetch`, timers, `Date` and `process.env` belong in the error channel, the `HttpClient`, the `Clock` and the entry file.
    9. **Prove it.** `bunx --no-install basalt-server doctor .` exits 0 with no `effect-*` finding; the process smoke still boots, answers `/health` and exits 0 on SIGTERM with `effect runtime: disposed in N ms` printed.

### In a workspace

A server at `apps/<name>` of a Bun workspace takes three changes the single-package steps do not show:

- **Doctor** runs the server's own bin with its directory and entry: `apps/<name>/node_modules/.bin/basalt-server doctor apps/<name> --entry src/main.ts` (or `"basaltServer": { "entry": "src/main.ts" }` in that `package.json`, from the release that reads it). The bin lives in `apps/<name>/node_modules/.bin` and the root does not declare the package, so step 8 finds nothing at the root.
- **No-console** exempts only the entry files `**/src/index.ts` and `**/src/main.ts`. An entry named otherwise gets its own override beside `extends` in the server's `.oxlintrc.json`: `{ "overrides": [{ "files": ["**/src/main.ts"], "rules": { "no-console": "off" } }] }`.
- **Coverage**: Bun reads the `bunfig.toml` of the directory a suite runs in, not one above it. A gate that runs
  `bun run --cwd apps/<name> test` never reads a root floor: put step 9's keys, `coverage = true` included, in
  `apps/<name>/bunfig.toml`. A gate that runs the suite from the root keeps the floor in the root `bunfig.toml` without
  `coverage = true` (it would reach every suite there) and passes `--coverage` in the server's runs.

Run `make consumer-check REPO=<name>` in the `basalt-server` repo against a server's own gate before relying on a
release; a server in a directory with its own `bun.lock` adds `PKG=<dir>` and, to skip the rest of the gate,
`TARGET=<make target>`. No hostname, token or private name belongs in a server's copy of these steps.
