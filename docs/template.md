# The template

`packages/server/template/` is what `basalt-server init` copies: the smallest full server, as `<path>.tpl` files (no tool of this repo reads a `.tpl`, and a dot file survives `npm pack`). `{{name}}` and `{{pin:<package>}}` are the only placeholders; `src/init/index.ts` fills a pin from `versions.json`, the first set of `effect-tools.json`, `basalt-config`'s `toolPins` and this package's manifest. Three pins no package here carries (Bun, `@types/bun`, `zod`) are `FIXED_PINS`, which `test/init.test.ts` holds equal to the root and the reference app: a move of theirs moves there. The template is not formatted or linted in this repo: write it in the shape `oxfmt` leaves, because `make template-check` fails on the generated server's own `make check`. Change the template with the reference app in mind: a pattern the reference app changes moves into the template in the same commit. A generated server's `make deploy`, `verify` and `version` are stubs: deploy wiring is the server's own repo's.

## The gate

`make template-check` (`scripts/template-check.ts`) packs both packages, installs them into a scratch project, runs the installed `basalt-server init`, points the generated server at the same tarballs, and runs its `make check`, `doctor`, a boot with a `/health` probe and a SIGTERM drain, then plants a `try` in `src/services` and asserts the lint refuses it. `--keep` leaves the scratch directory. CI runs it as the job `template`.

To format a template file: generate a copy (`bun packages/server/src/cli.ts init <dir> --name zzfmtname`), run `bunx oxfmt -c oxfmt.config.ts <dir>`, and copy the result back with the name turned into `{{name}}`.
