# {{name}}

A Bun server on the basalt-server standard: Elysia 2 is the edge, Effect owns every I/O. Before writing a guard, a telemetry
call, a signal handler, a layer, a route's runner, a test launcher or a lint rule, read `node_modules/basalt-server/AGENTS.md`:
the package already owns each.

## Commands

| Command | What |
|-|-|
| `bun install` | once after the copy; commit `bun.lock` |
| `make check` | the whole gate: format, lint, Effect lint, types, pin compare, `basalt-server doctor`, tests |
| `make check-fast` | the static checks only |
| `make deploy`, `make verify`, `make version` | stubs that exit 1 and name what each must do: wire them for the host this server runs on |

## Layout

| Folder | Holds | Imports |
|-|-|-|
| `src/main.ts` | the process: the only reader of `process.env`, the boot and drain steps | everything |
| `src/http` | Elysia: `createApp`, the guard, one route factory per resource, the error documents | Elysia, the services |
| `src/services` | one `Context.Service` per dependency with its layer, the use cases, the fakes in `fakes.ts` | Effect, no Elysia |
| `src/core` | types, parsing, the environment | neither Effect nor Elysia |

`GET /upstream` and `src/services/upstream.ts` are the example of a route and a service over `HttpClientLive`: replace them with the first real resource, keep the shape. `Db` and `Transactions` are in the runtime; a table, a migration folder and `migrateOnStart` (a boot step before the runtime) come with the first one, and the process test then starts its database with `startTestDatabase`.

## Rules

- A dependency is a service with its fake in `services/fakes.ts`: no mocking calls. A test of time advances the TestClock and never sleeps.
- A route declares a schema for every status it answers and answers errors as problem documents (`http/problem.ts`).
- Every dependency is pinned exactly; the Elysia and Effect pins come from `basalt-server/versions.json`. Move them only with a release of the package.
- The server is strict (`basaltServer.strict: true` in `package.json`): `basalt-server doctor` proves every flag. Fix the site; lowering a flag takes an allow with its reason.
