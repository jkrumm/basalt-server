/** The store shape: the statements on a real Postgres, in a database of this file. */
import { startTestDatabase, type TestDatabase } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { postgresNotes } from '../src/adapters/postgres-notes.ts'
import { createDb, dbTransactions, migrateOnStart, type DbClient } from '../src/db/client.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))

let database: TestDatabase
let client: DbClient

beforeAll(async () => {
  database = await startTestDatabase()
  // Two processes starting together: the lock runs them one after the other.
  await Promise.all([
    migrateOnStart(database.url, MIGRATIONS),
    migrateOnStart(database.url, MIGRATIONS),
  ])
  client = createDb(database.url)
}, 60_000)

afterAll(async () => {
  await client?.close()
  await database?.stop()
})

const note = (n: number, createdAt: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  body: `note ${n}`,
  createdAt: new Date(createdAt),
})

test('inserts, finds and lists newest first up to the limit', async () => {
  const store = postgresNotes(client.db)
  const older = note(1, '2026-03-01T10:00:00.123Z')
  const newer = note(2, '2026-03-02T10:00:00.000Z')
  await dbTransactions(client.db).run(async (tx) => {
    await store.insert(tx, older)
    await store.insert(tx, newer)
  })
  expect(await store.find(older.id)).toEqual(older)
  expect(await store.find(note(9, '2026-03-01T00:00:00Z').id)).toBeUndefined()
  expect(await store.list(10)).toEqual([newer, older])
  expect(await store.list(1)).toEqual([newer])
})

test('deletes what was created before the cutoff and counts it', async () => {
  const store = postgresNotes(client.db)
  const old = note(3, '2025-01-01T00:00:00.000Z')
  const atCutoff = note(4, '2025-06-01T00:00:00.000Z')
  await dbTransactions(client.db).run(async (tx) => {
    await store.insert(tx, old)
    await store.insert(tx, atCutoff)
  })
  expect(await store.deleteCreatedBefore(atCutoff.createdAt)).toBe(1)
  expect(await store.find(old.id)).toBeUndefined()
  expect(await store.find(atCutoff.id)).toEqual(atCutoff)
  expect(await store.deleteCreatedBefore(atCutoff.createdAt)).toBe(0)
})

test('the journal lives in the app schema, applied once', async () => {
  const rows = await client.db.execute(
    sql`select count(*)::int as applied from reference.__drizzle_migrations`,
  )
  expect(rows[0]?.['applied']).toBe(2)
})

test('a serving connection carries the limits', async () => {
  const rows = await client.db.execute(
    sql`select current_setting('application_name') as app,
      current_setting('statement_timeout') as statement,
      current_setting('lock_timeout') as lock,
      current_setting('idle_in_transaction_session_timeout') as idle`,
  )
  expect({ ...rows[0] }).toEqual({
    app: 'basalt-reference',
    statement: '30s',
    lock: '10s',
    idle: '1min',
  })
})
