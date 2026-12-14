# Strict flags

A server declares how strict it is in its `package.json`, and doctor proves each declared flag from the effective configuration. The command and the `allow` exception are in `DOCTOR.md` beside this file.

Two presets hold the flags that are configuration: `basalt-server/tsconfig-strict.json` (both compiler options; list it after the base in `extends`) and `basalt-server/oxlint-strict.json` (both lint rules; extend it in place of `oxlint.json`). A server with every site fixed takes them; one adopting a flag at a time sets that flag alone, as below. `effect` has no preset of its own: `oxlint-effect.json` covers the default layout.

Each heading below is a flag id, in the order to adopt them: cheapest first, as the first server to take the level (the pilot) met them on 2026-12-14. Its whole row was about 10 minutes of work plus one `make check-fast`. A compiler option that cost it nothing was already set in its shared tsconfig; a server without it pays for the sites, so count your own before you plan.

## `exactOptionalPropertyTypes`

The compiler option is `true` in the nearest `tsconfig.json`, its `extends` chain resolved. It stops `{ x: undefined }` passed where `x` may only be absent: a key that exists, spreads over a default and serialises.

```json
{ "compilerOptions": { "exactOptionalPropertyTypes": true } }
```

Pilot: 0 findings, under 1 minute (already set). Where a site fails, leave the key out instead of passing `undefined`, or type it `x?: T | undefined` if `undefined` is a real value:

```ts
const options = { title, ...(every === undefined ? {} : { every }) }
```

## `noPropertyAccessFromIndexSignature`

The compiler option is `true` in the same chain. It stops a typo on a dot read that an index signature swallows.

```json
{ "compilerOptions": { "noPropertyAccessFromIndexSignature": true } }
```

Pilot: 0 findings, under 1 minute (already set). Where a site fails, read by key:

```ts
const port = process.env['PORT']
```

## `no-base-to-string`

The lint rule `typescript/no-base-to-string` is an error in every file outside `test/` and `*.test.ts`. It stops `[object Object]` written into a log, an error or a URL.

Turn it on in the `.oxlintrc.json` that extends the preset:

```json
{ "rules": { "typescript/no-base-to-string": "error" } }
```

Pilot: 1 finding, 2 minutes: an upstream's object printed into an error message. `String(value)` on an `unknown` does not satisfy the rule. This does, and prints a string as before:

```ts
const text = typeof value === 'string' ? value : JSON.stringify(value)
```

## `effect`

The Effect lint covers the whole layout: the server declares `effect`, the preset is extended, every services folder of `basaltServer.layout` is under the preset's services rules and every core folder under its import ban. A list of files covers no folder, and an `excludeFiles` may name test files only. It stops `fetch`, `Date`, `try` and raw promises in I/O code.

The default layout is covered by extending `basalt-server/oxlint-effect.json`. Another services folder takes an override of its own that repeats **every** rule of the preset's `**/src/services/**/*.ts` override (copy the `rules` from `node_modules/basalt-server/oxlint-effect.json`), with `"files": ["src/db/**/*.ts"]`. Another core folder repeats its `**/src/core/**` override the same way. A server not on Effect yet gets there by MIGRATING step 11.

Pilot: left off. 124 findings in 25 files (89 `async` functions, 21 `Date` reads, 8 `try`, 6 others) and six core files importing Effect or Elysia; 3 minutes to measure. The fix is the rest of the move to Effect, so it was allowed:

```json
{ "strict:effect": "124 findings in 25 files of src/app and src/clients (89 async functions, 21 Date reads) and six Effect or Elysia files in src/lib: the rest of the Effect move, more than a day" }
```

Count before you widen your own config. Name your services folders and your core folder, run this in the server's directory, and nothing of yours changes:

```sh
jq '{
  extends: ["./node_modules/@effect/tsgo/oxlint-presets/recommended.json", "./node_modules/basalt-server/oxlint-effect.json"],
  overrides: [
    (.overrides[] | select(.files[0] | contains("/services/")) | .files = ["src/app/**/*.ts", "src/clients/**/*.ts"] | .excludeFiles = ["**/*.test.ts"]),
    (.overrides[] | select(.files[0] | contains("/core/")) | .files = ["src/lib/**"])
  ]
}' node_modules/basalt-server/oxlint-effect.json > .oxlint.count.json
bunx --no-install effect-tsgo oxlint --type-aware -c .oxlint.count.json src
rm .oxlint.count.json
```

Doctor's finding names one folder, the first it finds uncovered. After you cover it, run doctor again: the next services folder, then the core folder.

## `no-unsafe-type-assertion`

The lint rule `typescript/no-unsafe-type-assertion` is an error in every file outside `test/` and `*.test.ts`, `scripts/` included. It stops a cast that claims a shape the data never had: parsed JSON, upstream bodies, rows.

```json
{ "rules": { "typescript/no-unsafe-type-assertion": "error" } }
```

Pilot: left off. 143 findings in 56 files (114 in `src`, 29 in `scripts`; 183 more in tests, which the flag leaves out); 3 minutes to measure. 34 were `as never` on a route's return, 15 cast parsed JSON, and clients had a generic `json as T` that hid one upstream shape per caller. Decoding them changes which live answers are accepted, so it was allowed:

```json
{ "strict:no-unsafe-type-assertion": "143 casts in 56 files of src and scripts (upstream bodies and rows cast to a type, json as T in the clients, as never route returns): decoding them with Schema changes which live answers are accepted, more than a day" }
```

A route's `as never` usually hides a status its `response` schema does not name. Name it and answer with `status()`:

```ts
.get('/notes/:id', { response: { 200: note, 404: Problem } }, async ({ params, status }) => {
  const found = await findNote(params.id)
  return found ?? status(404, notFound) // not: set.status = 404; return 'Not found' as never
})
```

A body from outside is decoded, not cast (`Schema.decodeUnknownEffect(Answer)`).

## Holding a flag off

The allow is `basaltServer.doctor.allow["strict:<flag>"]`, a reason as a string. Under `"strict": true` it is all you add. Under an object, add `"<flag>": true` in the same edit: an allow for a flag the object does not declare suppresses nothing, and doctor reports it.
