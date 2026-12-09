/**
 * The reference app's committed OpenAPI document: built in process from the routes on fakes (no port, no
 * database) and compared byte for byte with `apps/reference/openapi.json` by the package's contract check.
 * `--write` rewrites the file (`make spec`).
 */
import { fileURLToPath } from 'node:url'
import { OPENAPI_INFO } from '../apps/reference/src/http/openapi.ts'
import { specApp as referenceSpecApp } from '../apps/reference/src/http/spec.ts'
// By path: the root has no dependency on the workspace package, and it is the same module the app resolves.
import { checkContract } from '../packages/server/src/elysia/index.ts'

export const SPEC_FILE = fileURLToPath(new URL('../apps/reference/openapi.json', import.meta.url))

/** The reference app on fakes; the app lives beside the Effect it runs on, which the root does not install. */
export const specApp = () => referenceSpecApp(console.error)

/** What is wrong with the routes or the committed file, or an empty list; `write` rewrites the file. */
export const checkSpec = (options: { readonly file: string; readonly write: boolean }) =>
  checkContract({ app: specApp(), ...OPENAPI_INFO, ...options })

/** The command: exit code 0 when the file is what the routes say (or was rewritten), 1 with the findings printed. */
export async function run(
  argv: readonly string[],
  print: (text: string) => void,
  file = SPEC_FILE,
): Promise<number> {
  const wrong = await checkSpec({ file, write: argv.includes('--write') })
  if (wrong.length === 0) return 0
  print(wrong.join('\n'))
  return 1
}

if (import.meta.main) process.exit(await run(process.argv, console.error))
