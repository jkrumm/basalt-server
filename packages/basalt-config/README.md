# basalt-config

Oxlint base, format keys, tsconfig base and the tool versions they were tested with. Backend and frontend lint presets
extend this base; nothing in it is specific to either.

Part of the [`basalt-server`](https://github.com/jkrumm/basalt-server) repo, where its
[releases](https://github.com/jkrumm/basalt-server/releases) say what changed. License: Apache-2.0.

A repo declares `basalt-config` and the four tools below, and extends each file by path. Nothing is copied into it.

## Tool versions

Exact `toolPins` in `package.json`, not `peerDependencies`: a peer is installed by a production install of every server that
depends on this package, about 80 MB of tools a running server never loads. A repo declares the four in its
`devDependencies` at the same versions.

| Tool | Version |
|-|-|
| `oxlint` | 1.95.0 |
| `oxfmt` | 0.80.0 |
| `oxlint-tsgolint` | 7.0.2008 |
| `typescript` | 7.0.2 |

The pin compare fails a repo whose tool is missing, asked for in another version or as a range, or installed in another
version, and names the tool and both versions. Add it to `make check`, run where `package.json` is:

```sh
bun node_modules/basalt-config/src/pins.ts
```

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
`typescript`, `import`, `unicorn`, `promise` and `oxc`, and ten rules. Nothing is a warning.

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
`noPropertyAccessFromIndexSignature`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`, bundler
resolution, no emit). `lib` and `types` stay with the repo: a server needs Bun's, an app the DOM's. `include` too.
