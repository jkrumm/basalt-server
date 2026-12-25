import { SQL } from 'bun'
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import { migrateOnStart, type MigrateOptions } from '../../src/effect/db.ts'
import { errorLine } from '../../src/lifecycle/error-line.ts'
import { startTestDatabase, type TestDatabase, until } from '../../src/test-kit/index.ts'

setDefaultTimeout(60_000)

const LOCK_NAMESPACE = 7

let folder: string

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'migrate-'))
})

afterAll(() => rm(folder, { recursive: true, force: true }))

/** A migrations folder with one migration, in drizzle's layout. */
async function migrations(name: string, statement: string) {
  const root = join(folder, name)
  await mkdir(join(root, `20260101000000_${name}`), { recursive: true })
  await Bun.write(join(root, `20260101000000_${name}`, 'migration.sql'), statement)
  return root
}

const migrateWith = (
  database: TestDatabase,
  migrationsFolder: string,
  limits: Pick<MigrateOptions, 'lockTimeoutMs' | 'statementTimeoutMs'> = {},
) =>
  migrateOnStart({
    url: database.url,
    migrationsFolder,
    migrationsSchema: 'migrations',
    applicationName: 'migrate-test',
    lockNamespace: LOCK_NAMESPACE,
    ...limits,
  })

/** A database and one connection of the test beside the migrator's. */
async function withDatabase(work: (database: TestDatabase, other: SQL) => Promise<void>) {
  const database = await startTestDatabase()
  const other = new SQL(database.url, { max: 1 })
  try {
    await work(database, other)
  } finally {
    await other.close()
    await database.stop()
  }
}

test('a migration behind a held table lock fails at lockTimeoutMs and names it', () =>
  withDatabase(async (database, other) => {
    await other`CREATE TABLE t (id int)`
    const root = await migrations('locked', 'ALTER TABLE t ADD COLUMN added int;')
    await other.unsafe('BEGIN')
    await other.unsafe('LOCK TABLE t IN ACCESS SHARE MODE')

    const failure = await Effect.runPromise(
      Effect.flip(migrateWith(database, root, { lockTimeoutMs: 500 })),
    )
    await other.unsafe('COMMIT')

    expect(errorLine(failure)).toContain('lock timeout (lock_timeout 500 ms')
    const columns =
      await other`SELECT column_name FROM information_schema.columns WHERE table_name = 't'`
    expect([...columns]).toEqual([{ column_name: 'id' }])
  }))

test("the role's statement_timeout ends neither a long migration nor the wait for another's", () =>
  withDatabase(async (database, other) => {
    await other`ALTER ROLE CURRENT_USER SET statement_timeout = '500ms'`
    const root = await migrations('slow', 'SELECT pg_sleep(1);')
    // Another process is migrating: it holds the advisory lock for longer than either limit of this one.
    const holder = new SQL(database.url, { max: 1 })
    try {
      await holder.unsafe('BEGIN')
      await holder.unsafe(`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}, 1)`)
      const run = Effect.runPromise(migrateWith(database, root, { lockTimeoutMs: 500 }))
      // Observed here so a failure before the COMMIT is not an unhandled rejection.
      run.catch(() => {})
      await until(async () => {
        const [row] =
          await holder`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
        return row.waiting === 1
      }, 'the migrator waits for the lock')
      await Bun.sleep(700)
      await holder.unsafe('COMMIT')
      await run
    } finally {
      await holder.close()
    }
  }))
