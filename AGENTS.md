# basalt-server

One public repo for two npm packages and the app that proves them:

| Path | What |
|-|-|
| `packages/config` | `basalt-config`: oxlint base, format keys, tsconfig base, exact tool versions |
| `packages/server` | `basalt-server`: telemetry bootstrap, lifecycle and health, test kit, Elysia plugins, backend lint preset |
| `apps/reference` | the reference server, first consumer of both packages |

Status: bootstrap. The paths above do not exist yet; the first Issue builds the workspace, the gate and CI.

## Rules

- **Pull requests only.** One pull request per Issue, merged once CI is green on its head. Commits are conventional.
- **`make check` is the whole gate** and the one command CI runs.
- **A part enters a package when two servers already wrote it,** the reference app uses it, and one named server adopts it in that release.
- **Nothing is scaffolded or synced into a consumer.** A consumer imports, extends by path, or calls.
- **Every dependency is pinned exactly.** A new version waits seven days before it is taken.
- **A change a user of a package can notice adds one changie fragment in the same commit.** No release text is derived from commit subjects.
- **Publishing runs in CI only.** No token lives in the repo.
- **This repo is public.** No hostname, address, token, user name or private repo name in any file.
