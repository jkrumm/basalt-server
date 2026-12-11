/**
 * The one test of the test kit that runs a `bun test --parallel` of its own, about 200 MiB of workers: `make test` runs
 * it alone (SOLO_TESTS). It imports nothing of the package here, only in the run it starts, so it sets no coverage floor.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const KIT = join(import.meta.dir, '../../src/test-kit/index.ts')

let scratch: string

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'test-kit-shared-'))
})

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

/** A test file that keeps one table, which a second file on the same database could not create. */
const fixture = (out: string) => `import { SQL } from 'bun'
import { expect, test } from 'bun:test'
import { startTestDatabase } from ${JSON.stringify(KIT)}

test('has a database of its own', async () => {
  const database = await startTestDatabase()
  const sql = new SQL(database.url, { max: 1 })
  await sql\`CREATE TABLE mine (id int)\`
  const tables = await sql\`SELECT tablename FROM pg_tables WHERE schemaname = 'public'\`
  expect(tables.map((row) => row.tablename)).toEqual(['mine'])
  await Bun.write(${JSON.stringify(out)}, database.url + ' ' + database.dir)
  await sql.close()
}, 60_000)
`

test('two test files of a run in parallel workers share its cluster, each with its own database', async () => {
  const files = ['a', 'b'].map((name) => ({
    test: `./two-files-${name}.test.ts`,
    out: join(scratch, `two-files-${name}.out`),
  }))
  for (const file of files) await writeFile(join(scratch, file.test), fixture(file.out))
  // As another run would be: no variable of this runner reaches it.
  const { PATH = '', PG_BIN_DIR } = process.env
  const child = Bun.spawn(
    [process.execPath, 'test', '--parallel=2', ...files.map((file) => file.test)],
    {
      cwd: scratch,
      env: { PATH, ...(PG_BIN_DIR ? { PG_BIN_DIR } : {}) },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code, stdout + stderr).toBe(0)

  const [a = [], b = []] = await Promise.all(
    files.map(async (file) => (await Bun.file(file.out).text()).split(' ')),
  )
  const [url, dir = ''] = a
  expect(b[1]).toBe(dir)
  expect(b[0]).not.toBe(url)
  // Removed once the run is over, although no file stopped anything.
  const deadline = Date.now() + 20_000
  while (existsSync(dir) && Date.now() < deadline) await Bun.sleep(50)
  expect(existsSync(dir), 'the cluster of the run to be removed').toBe(false)
}, 90_000)
