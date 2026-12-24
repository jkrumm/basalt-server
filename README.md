<!-- about:start -->
# Basalt Server

Highly opinionated Bun and Elysia servers: Effect, OpenTelemetry, test suite, linting.

[![CI](https://github.com/jkrumm/basalt-server/actions/workflows/ci.yml/badge.svg)](https://github.com/jkrumm/basalt-server/actions/workflows/ci.yml) [![Scan](https://github.com/jkrumm/basalt-server/actions/workflows/security.yml/badge.svg)](https://github.com/jkrumm/basalt-server/actions/workflows/security.yml) [![npm](https://img.shields.io/npm/v/basalt-server)](https://www.npmjs.com/package/basalt-server) [![Licence](https://img.shields.io/github/license/jkrumm/basalt-server)](https://github.com/jkrumm/basalt-server)

[Website](https://basalt-ui.com) · [GitHub](https://github.com/jkrumm/basalt-server)
<!-- about:end -->

Shared standards for Bun and Elysia backends, as npm packages, so every server boots, lints and tests alike.

- `basalt-config` holds lint, format, tsconfig and tool pins; `basalt-server` holds telemetry, health, the test kit and Elysia plugins.
- `bunx basalt-server init` makes a server that passes `make check`.
- `basalt-server doctor` audits an existing server.
- `basalt-server` on npm. Read [docs/](docs/)

Agents: here, read [`AGENTS.md`](AGENTS.md); in a server, run `basalt-server doctor`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/overview-1.dark.svg">
  <img src="docs/pictures/overview-1.light.svg" width="480" alt="Your server takes its lint, format, tsconfig and tool pins from basalt-config, and its telemetry, health and test kit from basalt-server; its make check and its traces leave it.">
</picture>

## What the packages are for

`basalt-config` is the shared base for lint, format, tsconfig and tool pins. `basalt-server` is what a Bun and Elysia server shares on top of it:

- boot and drain: `lifecycle`, one health body and the drain order;
- telemetry: the OpenTelemetry bootstrap;
- the Elysia parts: `bearer`, the request span, the event-stream helper;
- the test kit: port finder, clock, wait helper, Postgres starter, process smoke;
- Effect services: the package decides how service code is written, with Effect owning every I/O and Elysia the edge;
- the backend lint preset, `doctor` (checks a server against this standard) and `versions.json` (the one Elysia release every server takes).

They are not:

- a framework over Elysia: a server calls Elysia, the packages hold parts of it;
- product logic: nothing one product's routes or rules decide;
- a database layer: the test kit starts a cluster, nothing models data;
- a job runner: the Jobs port on pg-boss stays in `apps/reference` (spike S7, `docs/spikes/s7.md`);
- anything only one server needs. It stays there until a second server writes the same.

A server that needs a change files a signal; how a lead judges it is in [AGENTS.md](AGENTS.md#judging-a-signal-from-a-server).

## A new server

```sh
bunx basalt-server init my-server --name my-server && cd my-server && bun install && make check
```

The template is the smallest full server on the standard: lifecycle, telemetry, one Effect service on the resilient `HttpClient`, a database layer, `/health`, the lint and the tests for the route, the service and the process. CI generates one from the packed packages on every change and runs its checks, so the command always yields a server that passes. Its `make deploy` and `make verify` are stubs: how it ships is its own repo's.

## Releases

Each package has its own version line and its own [GitHub releases](https://github.com/jkrumm/basalt-server/releases), tagged `<package>@<version>`, with notes written alongside each change. Packages are published from CI only, with [provenance](https://docs.npmjs.com/generating-provenance-statements). How a release is cut: [docs/release.md](docs/release.md).

Before installing, exempt `basalt-config` and `basalt-server` from Bun's release-age hold as described in [MIGRATING.md](MIGRATING.md#adopting-10); both are published by the owner's own pipeline. A server moves onto them in that order.

## The check workflow

`.github/workflows/check.yml` checks a Bun repo out, installs with a frozen lockfile and runs `make check`. How a repo calls it: [docs/check-workflow.md](docs/check-workflow.md).

## Develop

`apps/reference` is a small server that uses every part. Each part is taken from a server that already runs it; until a package holds a part, it is written there by hand.

`make check` is the whole gate. It needs [Bun](https://bun.sh) at the version `package.json` names, git, make, Node with npm, jq and the server binaries of PostgreSQL 16 or newer (`initdb`, `pg_ctl`: in `PG_BIN_DIR`, on `PATH`, from Homebrew or under `/usr/lib/postgresql`). CI runs it and then `make image`, which needs Docker.

Sibling: [basalt-ui](https://github.com/jkrumm/basalt-ui), the same idea for frontends.

## License

Apache-2.0
