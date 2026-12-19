# Lint

`.oxlintrc.json` beside the `package.json` that declares `basalt-server`, with `basalt-config`'s `oxlint` version and the `oxlint-tsgolint` of the first set of `effect-tools.json`. The preset reads the server's own `basalt-config`, a peer: declare it, exactly pinned.

```json
{ "extends": ["./node_modules/basalt-server/oxlint.json"], "ignorePatterns": ["node_modules", "dist", "coverage"] }
```

Run `bun lint --no-script --type-aware --deny-warnings` (or `oxlint --type-aware --deny-warnings`). The preset reads `../basalt-config/oxlint.json` beside itself, so the folder that lints declares `basalt-config` in its own `package.json` (a workspace member too): doctor `config-direct` names a folder that does not. On top of the `basalt-config` base:

- Elysia (`elysia`, `@elysia/*`, `@elysiajs/*`) only in `src/app.ts`, `src/http/` and `test/`. The `@opentelemetry/*` ban holds in `test/` too.
- No `mock.module`: make the dependency a port with a fake.
- `basalt-server/serve-port-zero`, in test files: `Bun.serve({ port: 0 })` needs a `hostname`, or another process can answer on the port. Name `'127.0.0.1'`.
- `basalt-server/await-matcher`, in test files: an `expect(…).rejects` or `.resolves` assertion is awaited or returned. bun types its matcher as `void`, so `typescript/no-floating-promises` does not see it, and `typescript/await-thenable` is off in all of `test/` (the base turns it off in `*.test.ts` only). Both rules are one JS plugin, `src/lint/test-rules.mjs`, loaded by the preset's `jsPlugins`.
- `no-console`, except in `**/src/index.ts`, `**/src/main.ts` (the entry `init` writes) and `scripts/`. Another entry file, or `src/**` where `console` is the logger, gets an override with `"no-console": "off"`.

An Effect server also extends `basalt-server/oxlint-effect.json` in the config its Effect lint runs: `src/effect/EFFECT.md`.
