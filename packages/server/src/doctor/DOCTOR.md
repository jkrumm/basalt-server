# basalt-server doctor

`basalt-server doctor [dir] [--entry <file>]` in the server's `make check` (`bunx --no-install basalt-server doctor .`): a read-only text scan, no network, skipping `node_modules`, `dist` and dot folders. In a workspace, run its own bin: `apps/<name>/node_modules/.bin/basalt-server doctor apps/<name>`. Findings print `file:line: rule-id: message`, then a summary. Exit 0 clean, 1 findings, 2 misuse.

The entry file is `src/index.ts`. A server with another names it in its `package.json`, relative to the checked directory: `{ "basaltServer": { "entry": "src/main.ts" } }`. `--entry` wins over it.

Rule ids: `src/doctor/RULES.md`, read when doctor reports one.

## Strict

`basaltServer.strict` says how strict the server is, by flag (`FLAGS.md`):

```json
{ "basaltServer": { "strict": { "no-base-to-string": true, "exactOptionalPropertyTypes": true } } }
```

Absent asks for nothing. An object names the flags the server has on, each `true`. `true` is every flag of the installed major; a flag added in a minor release joins it at the next major. Every run prints one line after the summary: `strict: 3 of 5 on, missing: effect, no-unsafe-type-assertion`, where "on" is declared and in effect. A declared flag not in effect is a `strict` finding; a flag an object leaves out is not.

The one way down is an allow of the flag, a reason and no `paths`: `"allow": { "strict:no-unsafe-type-assertion": "370 casts, replaced by Schema decodes in the Effect move" }`. The line then ends in `, allowed: no-unsafe-type-assertion`.

## Allow

A deliberate exception goes into `package.json` with its reason, which doctor prints beside the summary; an empty reason or an unknown id is a finding:

```json
{ "basaltServer": { "doctor": { "allow": { "local-telemetry": "replays stored rows with their own timestamps" } } } }
```

A string allows the rule in every file. Where only some files need it (test fixtures, a one-shot command in `src/`), name them, so the server's entry stays checked. `scripts/` needs no allow, as `local-signals` skips its files other than the entry. Each path is a file or a directory, relative to the checked directory, with no globs; a path that holds no scanned file is a finding. An allow that suppresses nothing is a finding too: a rule with no finding anywhere, or a path with no finding of that rule under it. Exit 1 names it: delete it, or point it at the file that needs it.

```json
{ "basaltServer": { "doctor": { "allow": { "local-signals": { "reason": "a one-shot migration that exits", "paths": ["src/migrate.ts"] } } } } }
```
