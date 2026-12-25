/** The note store and the migrations on a real Postgres, in databases of this file. */
import { startTestDatabase, type TestDatabase } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { isDatabaseUnavailable, poolLayer } from 'basalt-server/effect/db'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as SqlClient from 'effect/sql/SqlClient'
import { Transactions } from 'basalt-server/effect'
import { databaseLayer } from '../src/services/db.ts'
import { NoteStore } from '../src/services/notes.ts'
import { migrate } from './support/jobs.ts'

let database: TestDatabase
let runtime: ManagedRuntime.ManagedRuntime<NoteStore | Transactions | SqlClient.SqlClient, unknown>

beforeAll(async () => {
  database = await startTestDatabase()
  // Two processes starting together: the lock runs them one after the other.
  await Promise.all([migrate(database.url), migrate(database.url)])
  runtime = ManagedRuntime.make(
    NoteStore.layer.pipe(Layer.provideMerge(databaseLayer({ url: database.url, max: 2 }))),
  )
}, 60_000)

afterAll(async () => {
  await runtime?.dispose()
  await database?.stop()
})

const run = <A, E>(program: Effect.Effect<A, E, NoteStore | Transactions | SqlClient.SqlClient>) =>
  runtime.runPromise(program)

const note = (n: number, createdAt: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  body: `note ${n}`,
  createdAt: new Date(createdAt),
})

const insertAll = (...notes: ReturnType<typeof note>[]) =>
  Effect.gen(function* () {
    const store = yield* NoteStore
    const transactions = yield* Transactions
    yield* transactions.run(Effect.forEach(notes, (each) => store.insert(each)))
  })

test('inserts, finds and lists newest first up to the limit, to the millisecond', async () => {
  const older = note(1, '2026-03-01T10:00:00.123Z')
  const newer = note(2, '2026-03-02T10:00:00.000Z')
  await run(insertAll(older, newer))
  const found = await run(
    NoteStore.use((store) =>
      Effect.all([
        store.find(older.id),
        store.find(note(9, '2026-03-01T00:00:00Z').id),
        store.list(10),
        store.list(1),
      ]),
    ),
  )
  expect(found).toEqual([older, undefined, [newer, older], [newer]])
})

test('deletes what was created before the cutoff and counts it', async () => {
  const old = note(3, '2025-01-01T00:00:00.000Z')
  const atCutoff = note(4, '2025-06-01T00:00:00.000Z')
  await run(insertAll(old, atCutoff))
  const outcome = await run(
    NoteStore.use((store) =>
      Effect.all([
        store.deleteCreatedBefore(atCutoff.createdAt),
        store.find(old.id),
        store.find(atCutoff.id),
        store.deleteCreatedBefore(atCutoff.createdAt),
      ]),
    ),
  )
  expect(outcome).toEqual([1, undefined, atCutoff, 0])
})

test('a transaction that fails writes nothing', async () => {
  const lost = note(5, '2026-01-01T00:00:00.000Z')
  const failing = Effect.andThen(insertAll(lost), Effect.fail('rolled back'))
  const outcome = await run(Transactions.use((transactions) => transactions.run(failing))).catch(
    (error: unknown) => error,
  )
  expect(outcome).toBe('rolled back')
  expect(await run(NoteStore.use((store) => store.find(lost.id)))).toBeUndefined()
})

test('the journal lives in the app schema, applied once, by name', async () => {
  const rows = await run(
    SqlClient.SqlClient.use(
      (sql) => sql`select name from reference.__drizzle_migrations order by id`,
    ),
  )
  expect(rows).toEqual([{ name: '20261201155217_init' }, { name: '20261201180557_outbox' }])
})

test('a serving connection carries the limits', async () => {
  const rows = await run(
    SqlClient.SqlClient.use(
      (sql) => sql`select current_setting('application_name') as app,
        current_setting('statement_timeout') as statement,
        current_setting('lock_timeout') as lock,
        current_setting('idle_in_transaction_session_timeout') as idle`,
    ),
  )
  expect(rows).toEqual([{ app: 'basalt-reference', statement: '30s', lock: '10s', idle: '1min' }])
})

/** What a query through a pool of its own fails with. */
async function failureOf(url: string, text: string, startupParameters?: Record<string, string>) {
  const exit = await Effect.runPromiseExit(
    SqlClient.SqlClient.use((sql) => sql.unsafe(text)).pipe(
      Effect.provide(
        poolLayer({
          url,
          max: 1,
          applicationName: 'reference-test',
          ...(startupParameters ? { startupParameters } : {}),
        }),
      ),
    ),
  )
  if (Exit.isSuccess(exit)) throw new Error(`${text}: expected a failure`)
  return Cause.squash(exit.cause)
}

test('a statement past its timeout and a host that does not resolve are outages, a statement that is wrong is not', async () => {
  const slow = await failureOf(database.url, 'SELECT pg_sleep(5)', { statement_timeout: '50' })
  expect(isDatabaseUnavailable(slow)).toBe(true)
  const unresolved = await failureOf('postgres://app@database.invalid:5432/app', 'SELECT 1')
  expect(isDatabaseUnavailable(unresolved)).toBe(true)
  const wrong = await failureOf(database.url, 'SELECT * FROM no_such_table')
  expect(isDatabaseUnavailable(wrong)).toBe(false)
}, 30_000)
