import { SQL } from 'bun'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startTestDatabase, type TestTemplate, until } from '../../src/test-kit/index.ts'

const KIT = join(import.meta.dir, '../../src/test-kit/index.ts')
const TIMEOUT_MS = 90_000

let scratch: string

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'test-kit-template-'))
})

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

async function query(url: string, statement: string): Promise<Record<string, unknown>[]> {
  const sql = new SQL(url, { max: 1 })
  try {
    return await sql.unsafe(statement)
  } finally {
    await sql.close()
  }
}

const nameOf = (url: string) => new URL(url).pathname.slice(1)

/** What migrations leave behind: a schema, rows, an extension, a role with a grant, database settings. */
async function migrate(url: string): Promise<void> {
  const name = nameOf(url)
  for (const statement of [
    'CREATE SCHEMA app',
    'CREATE EXTENSION pg_trgm WITH SCHEMA app',
    'CREATE TABLE app.item (id int GENERATED ALWAYS AS IDENTITY, name text)',
    "INSERT INTO app.item (name) VALUES ('seed')",
    `CREATE ROLE ${name}_reader`,
    `GRANT USAGE ON SCHEMA app TO ${name}_reader`,
    `GRANT SELECT ON app.item TO ${name}_reader`,
    `ALTER DATABASE ${name} SET search_path = app`,
    `ALTER ROLE ${name} IN DATABASE ${name} SET statement_timeout = '7s'`,
  ]) {
    await query(url, statement)
  }
}

test(
  'a template is prepared once, and each copy has all of it and no write of another copy',
  async () => {
    let prepared = ''
    let times = 0
    const template: TestTemplate = {
      key: 'copies',
      prepare: async (url) => {
        times++
        prepared = nameOf(url)
        await migrate(url)
      },
    }
    const [first, second] = await Promise.all([
      startTestDatabase({ template }),
      startTestDatabase({ template }),
    ])
    await query(first.url, "INSERT INTO item (name) VALUES ('mine')")
    expect(await query(first.url, 'SELECT id, name FROM item ORDER BY id')).toEqual([
      { id: 1, name: 'seed' },
      { id: 2, name: 'mine' },
    ])
    expect(await query(second.url, 'SELECT id, name FROM item')).toEqual([{ id: 1, name: 'seed' }])
    expect(await query(second.url, 'SHOW statement_timeout')).toEqual([{ statement_timeout: '7s' }])
    expect(
      await query(
        second.url,
        "SELECT tableowner = current_user AS own FROM pg_tables WHERE schemaname = 'app'",
      ),
    ).toEqual([{ own: true }])
    // The role that prepare made is the copy's to take.
    const sql = new SQL(second.url, { max: 1 })
    try {
      await sql.unsafe(`SET ROLE ${prepared}_reader`)
      expect(await sql`SELECT count(*)::int AS n FROM item`).toEqual([{ n: 1 }])
    } finally {
      await sql.close()
    }
    await query(second.url, 'DROP SCHEMA app CASCADE')
    await first.stop()
    const later = await startTestDatabase({ template })
    expect(await query(later.url, 'SELECT id, name FROM item')).toEqual([{ id: 1, name: 'seed' }])
    expect(times).toBe(1)
    await Promise.all([second.stop(), later.stop()])
  },
  TIMEOUT_MS,
)

test(
  'a prepare that failed fails every call of its key with that error, and runs once',
  async () => {
    let times = 0
    const template: TestTemplate = {
      key: 'failing',
      prepare: async () => {
        times++
        throw new Error('migration broke')
      },
    }
    const message = 'the test template "failing" was not prepared: Error: migration broke'
    await Promise.all(
      [1, 2].map(() => expect(startTestDatabase({ template })).rejects.toThrow(message)),
    )
    await expect(startTestDatabase({ template })).rejects.toThrow(message)
    expect(times).toBe(1)
  },
  TIMEOUT_MS,
)

/**
 * A process that asks for a copy of the key and prints what came of it. It takes this process for its run's
 * owner, as a worker of `bun test --parallel` does, so the children of a test share one cluster.
 */
async function child(key: string, body: string) {
  const file = join(scratch, `${key}-${crypto.randomUUID()}.ts`)
  await writeFile(
    file,
    `import { appendFile } from 'node:fs/promises'
import { startTestDatabase } from ${JSON.stringify(KIT)}
const template = { key: ${JSON.stringify(key)}, prepare: async () => { ${body} } }
await startTestDatabase({ template }).then(
  () => console.log('copied'),
  (error) => console.log(String(error)),
)
`,
  )
  const { PATH = '', PG_BIN_DIR } = process.env
  return Bun.spawn([process.execPath, file], {
    cwd: scratch,
    env: { PATH, BUN_TEST_WORKER_ID: '1', ...(PG_BIN_DIR ? { PG_BIN_DIR } : {}) },
    stdout: 'pipe',
    stderr: 'inherit',
  })
}

const output = (spawned: Awaited<ReturnType<typeof child>>) => new Response(spawned.stdout).text()

/** Each prepare leaves a line, and lasts long enough that the other process asks during it. */
const counted = (log: string) =>
  `await appendFile(${JSON.stringify(log)}, 'prepared\\n'); await Bun.sleep(1000)`

test(
  'two processes at once prepare a template once',
  async () => {
    const log = join(scratch, 'twice.log')
    const both = await Promise.all([1, 2].map(() => child('twice', counted(log))))
    expect(await Promise.all(both.map(output))).toEqual(['copied\n', 'copied\n'])
    expect(await readFile(log, 'utf8')).toBe('prepared\n')
  },
  TIMEOUT_MS,
)

test(
  'a prepare that failed is reported by every process, and no other runs it again',
  async () => {
    const log = join(scratch, 'broken.log')
    const body = `${counted(log)}; throw new Error('migration broke')`
    const both = await Promise.all([1, 2].map(() => child('broken', body)))
    const message = 'Error: the test template "broken" was not prepared: Error: migration broke\n'
    expect(await Promise.all(both.map(output))).toEqual([message, message])
    expect(await readFile(log, 'utf8')).toBe('prepared\n')
  },
  TIMEOUT_MS,
)

test(
  'what a killed preparer left is prepared anew',
  async () => {
    const started = join(scratch, 'killed.log')
    const stuck = await child(
      'killed',
      `await appendFile(${JSON.stringify(started)}, 'x'); await new Promise(() => setInterval(() => {}, 1000))`,
    )
    await until(() => Bun.file(started).exists(), 'the first prepare to start', 60_000)
    stuck.kill('SIGKILL')
    await stuck.exited
    const again = join(scratch, 'again.log')
    expect(await output(await child('killed', counted(again)))).toBe('copied\n')
    expect(await readFile(again, 'utf8')).toBe('prepared\n')
  },
  TIMEOUT_MS,
)
