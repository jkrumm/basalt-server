# basalt-server

Telemetry bootstrap, lifecycle and health, test kit, Elysia plugins and a backend lint preset for Bun servers.

**Status: being built.** Nothing is published yet. `basalt-server/telemetry`, `basalt-server/lifecycle`,
`basalt-server/test`, `basalt-server/elysia` (bearer guard, request span, event stream, contract check) and the lint
preset `basalt-server/oxlint.json` are the first parts; a server records its own signals
through `basalt-server/telemetry`; `AGENTS.md` says how to use them.

Part of the `basalt-server` repo. License: Apache-2.0.
