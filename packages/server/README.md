# basalt-server

Telemetry bootstrap, lifecycle and health, test kit, Elysia plugins and a backend lint preset for Bun servers.

Part of the [`basalt-server`](https://github.com/jkrumm/basalt-server) repo, where its
[releases](https://github.com/jkrumm/basalt-server/releases) say what changed. License: Apache-2.0.

```sh
bun add basalt-server basalt-config --exact
```

`telemetry` and `test` load the OpenTelemetry SDK, which a server declares too, at the versions in `versions.json`
([MIGRATING.md](https://github.com/jkrumm/basalt-server/blob/master/MIGRATING.md) has the command).

The package ships TypeScript source, for Bun; `basalt-server/test/node` is the one JavaScript bundle, for Node. It takes `basalt-config` as a peer, which the server declares and pins
itself.
Everything else but `@opentelemetry/api` is an optional peer at the version in `versions.json` (`elysia`, `effect`, `drizzle-orm`,
the OpenTelemetry SDK and exporters, `typebox`): a project installs what the entries it imports load, and no more.

| Subpath | What |
|-|-|
| `basalt-server/process` | `runProcess`: a helper program run from an argv with no shell, bounded in time and output, in a span (Bun only) |
| `basalt-server/sqlite` | `openSqlite`: a `bun:sqlite` database with WAL, a busy timeout and foreign keys; `{ readonly: true }` opens an existing file read-only (Bun only) |
| `basalt-server/env` | `parseEnv`: the environment through any Standard Schema, one line that names every wrong variable |
| `basalt-server/telemetry` | `startTelemetry`: traces, metrics and logs over OTLP, `parseOtlpHeaders` for `OTEL_EXPORTER_OTLP_HEADERS`, `createOtlpSender` for a body already encoded (a browser's, a replay), and the OpenTelemetry API a server records its own signals with |
| `basalt-server/job` | `startJob`: a named job without Effect on an interval, a cron line or a computed delay, `runJob` for one run; a root span and the `basalt.job.*` metrics per run, a report on failure, a stop that waits (Bun only) |
| `basalt-server/lifecycle` | `createLifecycle`: boot steps, signals, the drain with a deadline, `drainListener`, `drainSockets` for WebSocket servers and the health body |
| `basalt-server/test` | a private PostgreSQL cluster per test run, the server's entry as a process for a smoke test, a free port, a manual clock, a recording fetch, `until` |
| `basalt-server/test/sqlite` | `startTestSqlite`: a database in memory with the server's drizzle migrations applied (Bun only) |
| `basalt-server/test/node` | `freePort` and `startTestCluster` for a Node process, such as a Playwright suite |
| `basalt-server/elysia` | bearer guard, signed-cookie reader, request span, event stream response, in-process feed, contract check |
| `basalt-server/effect` | how service code is written: the runtime booted and drained with the lifecycle, a runner per request, tagged errors as problem documents and a resilient `HttpClient`; `effect/tracing` sends Effect's spans and logs through the OpenTelemetry bridge, `effect/db` is the Drizzle and `@effect/sql-pg` layer, `effect/libpq` the `PG*` defaults |
| `basalt-server/test/effect` | the fake transactions and a `TestClock` runtime for tests of Effect services |
| `basalt-server/oxlint.json` | the backend lint preset, on top of the `basalt-config` base |
| `basalt-server/oxlint-effect.json` | the Effect lint preset: the layout bans, no `try`, the global I/O bans in `src/services` |
| `basalt-server/oxlint-strict.json` | `oxlint.json` with the two strict lint rules at `error`, off in test files |
| `basalt-server/tsconfig-strict.json` | the two strict compiler options, listed after `basalt-config`'s base in `extends` |
| `basalt-server/versions.json` | the exact version of each optional peer the package was tested with |

A new server starts from `bunx basalt-server init <dir> --name <name>`, which copies the smallest full server on the standard into an empty directory, strict (`basaltServer.strict: true`): then `bun install` and `make check`.

The bin `basalt-server doctor [dir]` is the read-only check a server runs in its own `make check`: it names a local copy of
what the package ships, a pin that differs from `versions.json` and a missing telemetry or lifecycle bootstrap, as
`file:line` findings. Exit 0 is clean, 1 findings, 2 misuse.

How to use each part is in `AGENTS.md`, which the package ships. Moving a server onto the package, in order:
[MIGRATING.md](https://github.com/jkrumm/basalt-server/blob/master/MIGRATING.md).
