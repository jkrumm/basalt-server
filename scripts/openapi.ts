/**
 * The reference app's committed OpenAPI document: built in process from the routes on fakes (no port, no
 * database) and compared byte for byte with `apps/reference/openapi.json`. `--write` rewrites the file.
 */
import { fileURLToPath } from 'node:url'
import { createApp } from '../apps/reference/src/app.ts'
import { createNoteFeed } from '../apps/reference/src/app/note-feed.ts'
import { parseTokens } from '../apps/reference/src/app/tokens.ts'
import { OPENAPI_PATH } from '../apps/reference/src/http/openapi.ts'
import { systemClock, systemIds } from '../apps/reference/src/ports/clock.ts'
import {
  memoryJobs,
  memoryNotes,
  memoryOutbox,
  memoryTransactions,
} from '../apps/reference/src/ports/fakes.ts'
// By path: the root has no dependency on the workspace package, and it is the same module the app resolves.
import { createHealth } from '../packages/server/src/lifecycle/index.ts'

export const SPEC_FILE = fileURLToPath(new URL('../apps/reference/openapi.json', import.meta.url))

/** The route is guarded like every other, so the app built here knows one token. */
const TOKEN = '0'.repeat(32)

export async function buildSpec(): Promise<string> {
  const app = createApp({
    health: createHealth('spec'),
    tokens: parseTokens(`spec:${TOKEN}`),
    notes: {
      notes: memoryNotes(),
      outbox: memoryOutbox(),
      transactions: memoryTransactions(),
      jobs: memoryJobs(systemClock),
      clock: systemClock,
      ids: systemIds,
      feed: createNoteFeed(),
    },
    report: console.error,
  })
  const response = await app.handle(
    new Request(`http://localhost${OPENAPI_PATH}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
  )
  if (!response.ok) throw new Error(`GET ${OPENAPI_PATH} answered ${response.status}`)
  return `${JSON.stringify(await response.json(), null, 2)}\n`
}

/** Writes or compares the file; answers what is wrong, or nothing. */
export async function checkSpec(options: {
  readonly file: string
  readonly write: boolean
  readonly build?: () => Promise<string>
}): Promise<string | undefined> {
  const build = options.build ?? buildSpec
  const built = await build()
  if ((await build()) !== built) return 'two builds of one run differ'
  const file = Bun.file(options.file)
  if (options.write) {
    await file.write(built)
    return undefined
  }
  const committed = (await file.exists()) ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0)
  const wanted = Buffer.from(built)
  if (committed.equals(wanted)) return undefined
  let byte = 0
  while (byte < wanted.length && committed[byte] === wanted[byte]) byte += 1
  return `${options.file} differs from the routes at byte ${byte}: run \`make spec\` and commit it`
}

if (import.meta.main) {
  const wrong = await checkSpec({ file: SPEC_FILE, write: process.argv.includes('--write') })
  if (wrong !== undefined) {
    console.error(wrong)
    process.exit(1)
  }
}
