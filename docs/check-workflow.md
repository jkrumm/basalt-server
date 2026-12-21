# The check workflow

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
