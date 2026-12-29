# basalt-config

Oxlint base, format keys, tsconfig base, the tool versions they were tested with, a release tool, a path gate, a public scan and the slot wrapper of Apple repos. Backend and frontend lint presets
extend this base; nothing in it is specific to either.

Part of the [`basalt-server`](https://github.com/jkrumm/basalt-server) repo, where its
[releases](https://github.com/jkrumm/basalt-server/releases) say what changed. License: Apache-2.0.

A repo declares `basalt-config` beside every config that extends a preset (a direct `devDependency`, not one that arrives through another package), declares the tools it runs, and extends each file by path. Nothing is copied into it.

## Tool versions

Pin the tools in `toolPins` in `package.json`. A peer dependency would install about 80 MB of tools with every production install of every server that depends on this package, and a running server never loads them. A repo declares the tools it runs in its
`devDependencies` at the same versions.

| Tool | Version | Where a repo declares it |
|-|-|-|
| `bun` | 1.5.0 | `packageManager` as `bun@1.5.0`, and `@types/bun` |
| `oxlint` | 1.96.0 | `devDependencies` |
| `typescript` | 7.0.2 | `devDependencies` |

`oxfmt` and `oxlint-tsgolint` are no pins of the base: a repo that formats or lints type-aware takes the versions its
own `oxlint` and Effect lint set name (a server: `basalt-server`'s `effect-tools.json`).

The pin compare fails a repo whose declared tool is asked for in another version or as a range, or installed in another
version, and names the tool and both versions. A tool the repo does not declare is not compared. It reads Bun from
`packageManager` and `@types/bun`, never from the Bun that runs it. Add it to `make check`. The script ships in the installed package, not in this repo: run `bun node_modules/basalt-config/src/pins.ts` where `package.json` is.

## Lint

`.oxlintrc.json`:

```json
{
  "extends": ["./node_modules/basalt-config/oxlint.json"],
  "ignorePatterns": ["node_modules", "dist"]
}
```

A server or an app normally extends its backend or frontend preset instead, and the preset extends this file.
`ignorePatterns`, `env`, `globals` and `settings` are not inherited through `extends`, so each repo writes its own.

The base holds the categories `correctness` and `suspicious` at `error`, type-aware linting, the plugins
`typescript`, `import`, `unicorn`, `promise` and `oxc`, ten rules, and seven rules switched off (six below, one in "Off for Bun 1.5.0"). Nothing is a warning.

A frontend preset beside the base goes first in `extends`, the base or a backend preset last: a later entry wins, so the
base's levels hold. In the other order the preset's `suspicious: "warn"` turns every finding of the category into a
warning, which `--deny-warnings` fails on.

```json
{ "extends": ["./node_modules/basalt-ui/oxlint.json", "./node_modules/basalt-server/oxlint.json"] }
```

The rules are the ones most of nine consumer repos already enforced. A repo counts when its effective config
(`oxlint --print-config`, presets included) had the rule at `error` on 2026-12-01.

| Rule | Repos of 9 | In the two categories |
|-|-|-|
| `typescript/no-explicit-any` | 8 | no |
| `typescript/no-floating-promises` | 8 | yes |
| `typescript/await-thenable` | 8 | yes |
| `typescript/no-for-in-array` | 8 | yes |
| `typescript/no-implied-eval` | 8 | yes |
| `no-eval` | 8 | yes |
| `no-unused-vars` | 7 | yes |
| `eqeqeq` (`== null` allowed) | 7 | no |
| `no-var` | 7 | no |
| `import/no-duplicates` | 5 | no |

A rule that a category already holds is still named, so a preset or repo that lowers the category keeps it.

### Left off

The `suspicious` category brings rules that fired in volume on type-aware adoption, where the fix is a runtime guard or a
rewrite that changes behaviour. The base sets six off, and one off in test files, so no repo needs its own switch. Counts
are from eight consumer servers and apps on 2026-12-01; "Repos" counts those with about 30 findings or more.

| Rule | Repos | Highest | Why it is off |
|-|-|-|-|
| `typescript/no-unsafe-type-assertion` | 8 of 8 | 1743 | Parsed JSON, test doubles, typed client responses and generic casts; each fix is a schema parse or a guard |
| `unicorn/consistent-function-scoping` | 5 of 8 | 528 | Hoisting is a rewrite of every site, for no defect |
| `typescript/no-unnecessary-type-assertion` | 3 of 8 | 128 | The autofix is wrong in a directory without its own `tsconfig`, where the tool reads `Bun` and `Buffer` as error types |
| `typescript/consistent-return` | 2 of 8 | 57 | An exhaustive `switch` over a closed union that returns from every case counts as a missing return |
| `typescript/no-base-to-string` | 2 of 8 | 64 | Each of the 39 to 64 sites in two repos needs its own conversion at the call |
| `no-shadow` | 1 of 8 | 81 | It enters through the `suspicious` category, and the basalt-ui preset allows it: a server with a basalt-ui client got 5 findings from this default alone |
| `typescript/await-thenable` in `*.test.ts` and `*.test.tsx` | 3 of 8 | 59 | `bun-types` types `expect(…).rejects.x()` as `void`, so every awaited rejects assertion is flagged; the rule stays at `error` in source files |

A repo that wants one back sets it in its own `rules` after `extends` and fixes the sites first. For a server,
`typescript/no-base-to-string` and `typescript/no-unsafe-type-assertion` are strict flags of `basalt-server`, which
`basalt-server/oxlint-strict.json` turns on.

Left on, though a repo fires them: `typescript/unbound-method` (30 in one repo, 15 in another: a lost `this` is a real
defect), `unicorn/no-array-sort` (199 in one repo, 11 and 10 in two: `toSorted` is the fix), `typescript/no-misused-spread` (39 in one repo), `typescript/no-redundant-type-constituents` (5) and
`typescript/no-unnecessary-type-conversion` (22). Each is over 30 in one repo at most, so it stays a repo's own switch.

A repo for which a rule is wrong sets it off itself, with its count in a comment. One large repo did so for 16 more rules,
each 2 to 20 findings where the fix changes behaviour (`promise/always-return`, `unicorn/no-array-reverse`,
`no-unmodified-loop-condition`, `no-underscore-dangle`, `unicorn/prefer-add-event-listener`,
`unicorn/require-post-message-target-origin` and others); two Bun `Worker` repos did so for the last two, where the
suggested fix does not fit a worker.

Type-aware rules read the repo's `tsconfig`. A directory without one (a `scripts/` folder) needs a `tsconfig` that
includes it, or the tool reports Bun and Node types as errors. A `// oxlint-disable` comment may not reach a type-aware
finding; one consumer saw `typescript/no-unnecessary-type-parameters` ignore it. Where that happens, set the rule off for
the file in an `overrides` entry.

### Off for Bun 1.5.0

`unicorn/no-invalid-fetch-options` is off. Bun 1.5.0 reports it on a `fetch` whose `body` is `undefined` for a `GET`
(`{ method: 'GET', body: undefined }`, as a helper that passes the body through writes it), which is valid; the base
enables the rule through its category. Drop the switch when the oxlint that Bun lints with is newer than the one that
reports it. The note lives here and not in `oxlint.json`: a `//` comment in the file breaks
`import ... with { type: 'json' }` on Bun 1.4.5 and 1.5.0.

## Format

oxfmt has no `extends`. The keys are width 100, single quotes, no semicolons and trailing commas everywhere; a repo
spreads them in `oxfmt.config.ts` and adds its own keys after the spread:

```ts
import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default { ...base, ignorePatterns: ['**/*.md'] }
```

A `.oxfmtrc.json` beside it has to go.

## TypeScript

`tsconfig.json`:

```json
{
  "extends": "basalt-config/tsconfig.base.json",
  "compilerOptions": { "lib": ["ESNext"], "types": ["bun"] },
  "include": ["src"]
}
```

The base holds the strictness and module flags (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
`verbatimModuleSyntax`, `isolatedModules`, bundler resolution, no emit). `lib` and `types` stay with the repo: a server
needs Bun's, an app the DOM's. `include` too.

Two flags are a repo's choice, not the base's: `noPropertyAccessFromIndexSignature` (64, 111 and 2473 errors in three
repos, mostly `process.env.X` reads) and `exactOptionalPropertyTypes` (56 and 383 errors in two). Four repos turned off at least one. A
repo that takes them adds them to its own `compilerOptions` and fixes the sites in the same change: `process.env['X']`
for the first, `prop?: T | undefined` where a value may be absent for the second. For a server both are strict flags of
`basalt-server`, which `basalt-server/tsconfig-strict.json` turns on.

A server on 1.0.0 with both flags on sets them in its own `compilerOptions` before the bump: [MIGRATING.md](https://github.com/jkrumm/basalt-server/blob/master/MIGRATING.md#basalt-config-110-the-two-flags).

## Release

`basalt-release` previews and cuts the npm releases of a repo's packages and works out each version from the commits, so
nobody picks one by hand. It releases the packages under `packages/*` from `origin/master`, never from the local tree. It
is optional: no preset or check of basalt-config asks a repo to use it.

| Call | What it does |
|-|-|
| `basalt-release dry <package>` | prints the last tag, the next version, the commits that ask for it and the notes |
| `basalt-release release <package>` | the same preview, then asks you to type the version, dispatches `release.yml`, follows `publish.yml` and waits for npm |
| `basalt-release plan <package> [--sha <commit>] [--json]` | the preview for `HEAD` or any commit |
| `basalt-release plan <package> --sha <commit> --require <version> --notes-out <file> --name-out <file>` | the step of `release.yml`: exits 1 unless exactly that version is due, then writes the notes and the release's name |

`plan` and `dry` need no token. `release` needs `gh` signed in with write access, `npm` and `jq`. It has two settings:

- `--check-workflow <file>`: the workflow that has to be green on the commit, `check.yml` by default.
- `--after-publish <command>`: a shell command that runs in the repository root once the package is published, with the
  version as its last argument. When it fails, the tool says so and keeps its exit code.

The next version comes from the conventional commits that touch the package since its last tag, `<package>@<version>`.
The first release is 1.0.0. A breaking change is a major, or a minor while the major is 0. `feat` is a minor. `fix`,
`perf`, a revert and a moved `toolPins` entry in the package's manifest are a patch. Commits that touch only `*.test.ts`,
`*.test.tsx` or the package's own `test/` and `tests/` release nothing.

What the repo brings:

- `release.yml` with the inputs `package`, `version` and `sha` and the run name `release <package>@<version>`. It tags the
  commit and dispatches `publish.yml` on the tag, whose run name is `publish <package>@<version>`.
- `changie` as a `devDependency`, a `.changie.yaml` with one project per package, and fragments in `.changes/unreleased`.
  A first, minor or major release also needs a lead in `.changes/unreleased/<package>.lead.md`.
- An installed `node_modules`: the tool installs nothing, so the `make` target runs `bun install --frozen-lockfile` first.

| Exit | Meaning |
|-|-|
| 0 | npm serves the version, or nothing is due |
| 1 | refused or failed; the line above says why |
| 2 | no verb, no package or an unknown flag |
| 3 | published, and npm still serves the previous version: wait, do not release again |

A test can hold every fragment to valid YAML before it is committed: `parseFragment(path, text)` from
`basalt-config/release-notes` throws `<path> is not valid YAML: <why>`.

## Changed parts

`basalt-changed` runs, or selects for CI, only the parts of a repo a change reads, and reuses a green result. It is opt-in and runs on Bun: declare `basalt-config` at an exact version and call the bin.

The parts are in `basalt-changed.json` at the repository root (`--config` names another file):

```json
{
  "always": ["bun.lock", "package.json"],
  "parts": {
    "server": { "reads": ["src/", "test/"] },
    "app": { "ignore": ["docs/", "*.md", "!docs/cli.md"], "job": "app build" }
  }
}
```

| Key | Means |
|-|-|
| `reads` | the paths the part reads. Absent: every path, so a path no one listed selects it |
| `ignore` | paths taken out of `reads`; a leading `!` puts one back, and the last pattern that matches wins |
| `job` | the name of the CI job that proves the part; the part's name by default |
| `always` | paths that count for every part, `ignore` notwithstanding. The config file is one of them |

Patterns match as in bash's `[[ $path == $pattern ]]`: a trailing `/` is a directory, `*` crosses slashes, `[...]` is a class.

| Call | What it does |
|-|-|
| `basalt-changed run <part> [--stamp-extra <text>] -- <command...>` | runs the command when the branch or the working tree changes a file the part reads, against the merge base with origin's default branch. A green run is remembered for 7 days under the file contents, in the git directory all worktrees share; `--stamp-extra` adds what files do not say, such as a toolchain version. With `CI` or `BASALT_CHANGED_ALL` set it always runs |
| `basalt-changed base <part> --workflow <file> [--job <name>]` | prints the newest commit whose job of that name succeeded and that is an ancestor of `HEAD` or has `HEAD`'s tree; nothing when there is none |
| `basalt-changed select --workflow <file>` | prints `<part>=true\|false` for `$GITHUB_OUTPUT`, each part from the diff between its own proven commit and `HEAD`; a change of the workflow file selects every part |
| `basalt-changed select --paths` | the same from a list of changed files on stdin, no network |

Every doubt runs or selects the part: no proven commit, a git or API error, an empty list, a bad entry. A config file that names no part makes `select` exit 1, so let the jobs run when the selecting job fails.

The proof is GitHub's own record of this repository's runs (never a fork's): the newest 100 each from `push` and `pull_request` events. A skipped job is no success, and a matrix job counts when every `<name> (...)` succeeded. A job of a reusable workflow is named `<caller> / <job>`. A `pull_request` run tests the merge of its head with the base branch, so its proof is exact where a branch has to be up to date before it merges.

In a workflow:

```yaml
  select:
    runs-on: ubuntu-latest
    permissions: { contents: read, actions: read }
    outputs:
      server: ${{ steps.select.outputs.server }}
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - id: select
        env:
          GH_TOKEN: ${{ github.token }}
        run: bun run basalt-changed select --workflow ci.yml >> "$GITHUB_OUTPUT"
  server:
    needs: select
    if: ${{ !cancelled() && (needs.select.result != 'success' || needs.select.outputs.server != 'false') }}
```

`base` and `select --workflow` need `GH_TOKEN` with `actions: read`, `GITHUB_REPOSITORY` (set in Actions) and the full history (`fetch-depth: 0`).

## Apple slot

`basalt-apple-slot` runs an Apple build, test or device step of a macOS or iOS repo inside the dev host's machine budget. It is one shared wrapper in place of a copy per repo, and it is opt-in: declare `basalt-config` at an exact version and call the bin with `bunx` or through `node_modules/.bin`.

| Call | What it does |
|-|-|
| `basalt-apple-slot [--name <step>] <cmd...>` | one Apple job at a time across repos: `factory slot run --again --name <repository>-apple`. A `--name` must end in `-apple`, else exit 2 |
| `basalt-apple-slot --build <cmd...>` | a command that only compiles or tests inside the checkout: an ordinary macOS slot (`--mac`), named `<repository>-build` unless `--name` says otherwise |
| `basalt-apple-slot --sim <cmd...>` | boots `APPLE_SIM` (default `SWIFT_SIM`, else iPhone 17) first and shuts it down `APPLE_SIM_QUIET` seconds (600) after the last such step, or `APPLE_SIM_PRESSURE_QUIET` (180) under memory pressure. `KEEP_SIM=1` keeps it up |
| `basalt-apple-slot --alone <cmd...>` | a measured run: every simulator is shut down first |

Every mode puts a narrow `xcodebuild` first on `PATH`: it adds `-jobs ${APPLE_JOBS:-4}` to a build or test and `-collect-test-diagnostics never` to a test, unless the call names its own, and caps cargo and CMake alike (`APPLE_JOBS=0`: no cap). `xcrun xcodebuild` and `/usr/bin/xcodebuild` bypass it. Where there is no `factory` the command runs bare. Exit 75 means no slot came free in time and nothing ran. The header of [`apple-slot.sh`](src/apple/apple-slot.sh) has the rest.

## Public scan

`basalt-public-scan` is for public repos: it fails on tracked files that hold values no public repo should. It is opt-in, and no basalt-config preset or check asks for it.

To turn it on, declare `basalt-config` in `devDependencies` and add this line to the repo's `make check`:

```make
	bun run basalt-public-scan
```

| Call | Scans |
|-|-|
| `basalt-public-scan [repo-dir]` | The files git tracks in `repo-dir` (default: the working directory) |
| `basalt-public-scan --files <path...>` | Exactly these files, relative to the working directory, tracked or not |

Each finding is one line, `path:line: rule (first four characters…)`, and exits 1. So does a run that cannot read what it was asked to scan. Binary files are skipped.

It matches shapes only:

- IPv4 addresses, except loopback, `0.0.0.0` and the documentation ranges (RFC 5737)
- Tailnet and internal host names
- The usual token formats and private keys
- A long value given to a name that says it is secret
- A 1Password reference

It does not find private names, because a list of names to refuse would itself publish them.

There is no allow list. For a false positive, change the value so it no longer has the shape: use a placeholder or a documentation address in a text, or join the value from parts in a test. If a rule is wrong, [open an issue](https://github.com/jkrumm/basalt-server/issues).

From code, `basalt-config/public-scan` exports `main(argv)`, which prints the verdict and returns the exit code, and `scanText(path, text)`, which returns the findings of one text.
