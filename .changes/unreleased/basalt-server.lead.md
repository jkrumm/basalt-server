# Effect services, and which requests get a span

`basalt-server/effect` decides how a server's service code is written: Effect owns every I/O, Elysia is the edge that runs one program per request. The runtime booted and drained with the lifecycle, the runner, the problem mapping, the tracing layer, the resilient `HttpClient` and the database layer move into the package, with their fakes in `basalt-server/test/effect`, the lint preset `basalt-server/oxlint-effect.json` and doctor's `effect-*` rules. `effect` and every `@effect/*` package are optional peers pinned exactly by `versions.json`. A server with hand-written I/O moves in step 11 of "Adopting 1.0" in MIGRATING.md; one without Effect needs nothing.

`requestSpan` also takes `shouldTrace`, so a server keeps whole path prefixes out of its traces, and `attributes`, so it adds its own values to a span. A server that kept a local request span for either reason can delete it.

`basalt-server init <dir> --name <name>` starts a new server from a template on this standard: run it, then `bun install` and `make check`. CI generates a server from the packed packages on every change and runs its checks, so the template cannot drift from the package.
