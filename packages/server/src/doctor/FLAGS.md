# Strict flags

A server declares how strict it is in its `package.json`, and doctor proves each declared flag from the effective configuration. The command and the `allow` exception are in `DOCTOR.md` beside this file.

Two presets hold the flags that are configuration: `basalt-server/tsconfig-strict.json` (both compiler options; list it after the base in `extends`) and `basalt-server/oxlint-strict.json` (both lint rules; extend it in place of `oxlint.json`). A server with every site fixed takes them; one adopting a flag at a time sets that flag alone, as below. `effect` has no preset of its own: `oxlint-effect.json` covers the default layout.

Each heading below is a flag id, in the order to adopt them.

## `no-base-to-string`

The lint rule `typescript/no-base-to-string` is an error in every file outside `test/` and `*.test.ts`. It stops `[object Object]` written into a log, an error or a URL.

Turn it on in the `.oxlintrc.json` that extends the preset:

```json
{ "rules": { "typescript/no-base-to-string": "error" } }
```

## `exactOptionalPropertyTypes`

The compiler option is `true` in the nearest `tsconfig.json`, its `extends` chain resolved. It stops `{ x: undefined }` passed where `x` may only be absent: a key that exists, spreads over a default and serialises.

```json
{ "compilerOptions": { "exactOptionalPropertyTypes": true } }
```

## `noPropertyAccessFromIndexSignature`

The compiler option is `true` in the same chain. It stops a typo on a dot read that an index signature swallows.

```json
{ "compilerOptions": { "noPropertyAccessFromIndexSignature": true } }
```

## `effect`

The Effect lint covers the whole layout: the server declares `effect`, the preset is extended, every services folder of `basaltServer.layout` is under the preset's services rules and every core folder under its import ban. A list of files covers no folder, and an `excludeFiles` may name test files only. It stops `fetch`, `Date`, `try` and raw promises in I/O code.

The default layout is covered by extending `basalt-server/oxlint-effect.json`. Another services folder takes an override of its own that repeats **every** rule of the preset's `**/src/services/**/*.ts` override (copy the `rules` from `node_modules/basalt-server/oxlint-effect.json`), with `"files": ["src/db/**/*.ts"]`. Another core folder repeats its `**/src/core/**` override the same way. A server not on Effect yet gets there by MIGRATING step 11.

## `no-unsafe-type-assertion`

The lint rule `typescript/no-unsafe-type-assertion` is an error in every file outside `test/` and `*.test.ts`. It stops a cast that claims a shape the data never had: parsed JSON, upstream bodies, rows.

```json
{ "rules": { "typescript/no-unsafe-type-assertion": "error" } }
```
