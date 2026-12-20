# basalt-server

Shared standards for Bun and Elysia servers, as code a server installs.

Two packages are built here:

- `basalt-config`: an oxlint base, format keys, a tsconfig base and the exact tool versions they were tested with.
- `basalt-server`: a telemetry bootstrap, a lifecycle module with one health body, a test kit, Elysia plugins and a backend lint preset.

`apps/reference` is a small server that uses every part. Each part is taken from a server that already runs it; until a package holds a part, it is written there by hand.

**Status:** the reference server runs, and both packages are released: `basalt-config` and `basalt-server` start at 1.0.0 on npm. Before installing, exempt both from Bun's release-age hold as described in [MIGRATING.md](MIGRATING.md#adopting-10); both are published by the owner's own pipeline. A server moves onto them in that order.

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

## The check workflow

`.github/workflows/check.yml` checks a Bun repo out, installs with a frozen lockfile and runs `make check`. Pin the sha of a commit on `master`: never a pull request head (a rebase merge rewrites it) and never a branch.

```yaml
on: { pull_request: {}, push: { branches: [master] } }
permissions: { contents: read }
concurrency: # stays with the caller
  group: check-${{ github.event_name == 'pull_request' && github.ref || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs: # keep the one that fits
  public: # hosted ubuntu-24.04
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
  private:
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
    with: { runs-on: '["self-hosted","linux"]' }
  macos:
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
    with: { runs-on: '"macos-26"' }
```

The gate always runs the Bun of `packageManager` in `package.json`. All inputs are optional: `runs-on`, `timeout-minutes` (15), `fetch-depth` (1), `pg-bin-dir` (the directory of `initdb` and `pg_ctl`, exported as `PG_BIN_DIR`; empty leaves the test kit's own search), `setup` (bash before the check) and `command` (`make check`). After the install, a step `critical advisories` runs `bun audit --production --audit-level=critical` and fails the run on a critical advisory in a production dependency; a registry that does not answer in three tries warns and passes. A run that leaves `coverage/lcov.info` has it uploaded as the artifact `coverage-lcov`, kept 7 days. Unless the repo is private, `runs-on` is one `ubuntu-`, `macos-` or `windows-` label as a JSON string; anything else fails on a hosted runner. This catches a mistake, not a hostile pull request, which can edit the caller.

One caller can run several gates in parallel, each with its own `command`, and a final job that waits for all of them. A runner with PostgreSQL in its own directory sets `pg-bin-dir`:

```yaml
on: { pull_request: {}, push: { branches: [master] } }
permissions: { contents: read }
jobs:
  static:
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
    with: { command: make static }
  tests-unit:
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
    with: { command: make tests-unit, pg-bin-dir: /usr/lib/postgresql/16/bin }
  tests-server:
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
    with: { command: make tests-server, pg-bin-dir: /usr/lib/postgresql/16/bin }
  done:
    needs: [static, tests-unit, tests-server]
    runs-on: ubuntu-24.04
    steps:
      - run: echo 'all gates passed'
```

## Develop

`make check` is the whole gate. It needs [Bun](https://bun.sh) at the version `package.json` names, git, make, Node with npm, jq and the server binaries of PostgreSQL 16 or newer (`initdb`, `pg_ctl`: in `PG_BIN_DIR`, on `PATH`, from Homebrew or under `/usr/lib/postgresql`). CI runs it and then `make image`, which needs Docker.

Sibling: [basalt-ui](https://github.com/jkrumm/basalt-ui), the same idea for frontends.

## License

Apache-2.0
