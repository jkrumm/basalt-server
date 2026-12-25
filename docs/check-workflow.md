# The check workflow

A push that a pull request's run already proved can skip it: [the `proven` action](#skipping-the-gate-on-a-proven-push).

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

## Skipping the gate on a proven push

The action `.github/actions/proven` tells a push to the default branch whether the gate has to run again. Its one output, `run`, is the id of the green `pull_request` run that stands for the pushed commit, and is set only when all of these hold: the commit is the merge commit of exactly one pull request and has the same tree as that pull request's head; the head contains the tip the push moved from and has a green `pull_request` run; and the branch's last finished run is green. Anything else, including a failed lookup, leaves `run` empty, and the job summary says why.

```yaml
jobs:
  proven:
    if: github.event_name == 'push'
    runs-on: ubuntu-24.04
    timeout-minutes: 2
    continue-on-error: true # an optimisation: whatever fails here, the gate runs
    permissions: { contents: read, actions: read, pull-requests: read }
    outputs:
      run: ${{ steps.proven.outputs.run }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { sparse-checkout: package.json, sparse-checkout-cone-mode: false, persist-credentials: false }
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
        with: { bun-version-file: package.json }
      - id: proven
        continue-on-error: true
        uses: jkrumm/basalt-server/.github/actions/proven@<40-character sha>
  check:
    needs: proven
    if: ${{ !cancelled() && needs.proven.outputs.run == '' }}
    uses: jkrumm/basalt-server/.github/workflows/check.yml@<40-character sha>
```

The action judges by the runs of `ci.yml`, whichever workflow calls it: without a `ci.yml` the gate always runs, and another workflow may skip only what `ci.yml` has run. Keep `!cancelled()` in the condition, since the `proven` job is skipped on a pull request. A job that collects the gates' results may count a skipped gate as green only when `run` is not empty.
