# Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `basalt-config`'s `oxlint` and `oxlint-tsgolint` versions. The preset reads the server's own `basalt-config`, a peer: declare it, exactly pinned.

```json
{ "extends": ["./node_modules/basalt-server/oxlint.json"], "ignorePatterns": ["node_modules", "dist", "coverage"] }
```

Run `oxlint --type-aware --deny-warnings`. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, `src/http/` and `test/`. The `@opentelemetry/*` ban holds in `test/` too.
- No `mock.module`: make the dependency a port with a fake.
- `basalt-server/serve-port-zero`, in test files: `Bun.serve({ port: 0 })` needs a `hostname`, or another process can answer on the port. Name `'127.0.0.1'`. The rule is a JS plugin, `src/lint/serve-port-zero.mjs`, loaded by the preset's `jsPlugins`.
- `no-console`, except in `**/src/index.ts`, `**/src/main.ts` (the entry `init` writes) and `scripts/`. Another entry file, or `src/**` where `console` is the logger, gets an override with `"no-console": "off"`.

An Effect server also extends `basalt-server/oxlint-effect.json` in the config its Effect lint runs: `src/effect/EFFECT.md`.
