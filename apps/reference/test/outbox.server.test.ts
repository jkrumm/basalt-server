/** The outbox on a real Postgres with the real job queue, in a database of this file. */
import { createFeed } from 'basalt-server/elysia'
import { startTestDatabase, type TestDatabase, until } from 'basalt-server/test'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { createLifecycle } from 'basalt-server/lifecycle'
import { fileURLToPath } from 'node:url'
import { postgresNotes } from '../src/adapters/postgres-notes.ts'
import { postgresOutbox } from '../src/adapters/postgres-outbox.ts'
import { DELIVERY_QUEUE } from '../src/app/delivery.ts'
import { createNote, NOTE_CREATED_MESSAGE } from '../src/app/notes.ts'
import { compose } from '../src/compose.ts'
import { createDb, dbTransactions, type DbClient, type DbTx } from '../src/db/client.ts'
import { parseEnv } from '../src/env.ts'
import { systemClock, systemIds } from '../src/ports/clock.ts'
import type { Jobs } from '../src/ports/jobs.ts'
import type { Note } from '../src/ports/notes.ts'
import { migrate, testJobs } from './support/jobs.ts'

const WORKER = fileURLToPath(new URL('support/delivery-worker.ts', import.meta.url))

let database: TestDatabase
let client: DbClient
let jobs: Jobs<DbTx>
const children: Bun.Subprocess[] = []

beforeAll(async () => {
  database = await startTestDatabase()
  await migrate(database.url)
  client = createDb(database.url, { max: 2 })
  jobs = await testJobs(database.url)
}, 60_000)

beforeEach(async () => {
  await client.db.execute(sql`truncate reference.notes, reference.outbox`)
  await client.db.execute(sql`delete from reference.job where name = ${DELIVERY_QUEUE}`)
})

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL')
  await jobs?.stop()
  await client?.close()
  await database?.stop()
})

const ports = (queue: Jobs<DbTx> = jobs) => ({
  notes: postgresNotes(client.db),
  outbox: postgresOutbox(client.db),
  transactions: dbTransactions(client.db),
  jobs: queue,
  clock: systemClock,
  ids: systemIds,
  feed: createFeed<Note>(),
})

async function counts() {
  const [row] = await client.db.execute(sql`
    select (select count(*)::int from reference.notes) as notes,
      (select count(*)::int from reference.outbox) as messages,
      (select count(*)::int from reference.job where name = ${DELIVERY_QUEUE}) as jobs`)
  return { ...row }
}

const rows = () =>
  client.db.execute(
    sql`select id, status, attempts, jsonb_typeof(body) as body from reference.outbox`,
  )

test('a note commits with one outbox row and one job', async () => {
  await createNote(ports(), { body: 'kept' })
  expect(await counts()).toEqual({ notes: 1, messages: 1, jobs: 1 })
  const [row] = await rows()
  expect(row).toMatchObject({ status: 'pending', attempts: 0, body: 'object' })
  const stored = await postgresOutbox(client.db).find(String(row?.['id']))
  expect(stored?.body).toEqual(NOTE_CREATED_MESSAGE.body)
})

test('a failure after every insert leaves no note, row or job', async () => {
  const failing: Jobs<DbTx> = {
    ...jobs,
    async enqueue(...args) {
      await jobs.enqueue(...args)
      throw new Error('forced')
    },
  }
  const failure = await createNote(ports(failing), { body: 'lost' }).catch((e: unknown) => e)
  expect(failure).toEqual(new Error('forced'))
  expect(await counts()).toEqual({ notes: 0, messages: 0, jobs: 0 })
})

test('an attempt is recorded once, and only on a pending row', async () => {
  await createNote(ports(), { body: 'kept' })
  const store = postgresOutbox(client.db)
  const transactions = dbTransactions(client.db)
  const id = String((await rows())[0]?.['id'])
  const next = new Date('2026-03-01T10:00:00.000Z')
  const fail = (attempts: number, status: 'pending' | 'failed') =>
    transactions.run((tx) => store.recordFailure(tx, id, { attempts, status, nextAttemptAt: next }))

  expect(await fail(1, 'pending')).toBe(true)
  expect(await fail(1, 'pending')).toBe(false)
  expect(await store.find(id)).toMatchObject({ attempts: 1, nextAttemptAt: next })
  await store.markDelivered(id, next)
  expect(await store.find(id)).toMatchObject({
    status: 'delivered',
    attempts: 2,
    deliveredAt: next,
  })
  expect(await fail(3, 'failed')).toBe(false)
  await store.markDelivered(id, new Date())
  expect(await store.find(id)).toMatchObject({ attempts: 2, deliveredAt: next })
  expect(await store.find(crypto.randomUUID())).toBeUndefined()
})

test('the drain lets the running delivery finish before it closes the pool', async () => {
  const posted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<{ ok: true }>()
  const env = parseEnv({ DATABASE_URL: database.url, API_TOKENS: `ci:${'a'.repeat(32)}` })
  const handlers = new Map<string, (cause: unknown) => void>()
  const exited = Promise.withResolvers<number>()
  const lines: string[] = []
  const lifecycle = createLifecycle({
    version: 'abc',
    process: { on: (event, listener) => handlers.set(event, listener) },
    exit: exited.resolve,
    console: { log: () => {}, error: (line) => lines.push(line) },
  })
  const composed = await compose(env, {
    health: lifecycle.health,
    report: () => {},
    log: () => {},
    gateway: {
      post: () => {
        posted.resolve()
        return answer.promise
      },
    },
  })
  await createNote(composed.deps.notes, { body: 'in flight' })
  await posted.promise
  for (const step of composed.release) lifecycle.onDrain(step.name, () => step.run())
  handlers.get('SIGTERM')?.(undefined)
  await Bun.sleep(200)
  answer.resolve({ ok: true })

  expect(await exited.promise).toBe(0)
  expect(lines).toEqual([])
  // Delivered: the mark was written, so the pool was still open when the handler ended.
  expect((await rows())[0]).toMatchObject({ status: 'delivered', attempts: 1 })
  expect(composed.release.map((step) => step.name)).toEqual(['retention', 'jobs', 'database'])
}, 30_000)

test('compose starts the schedule only when asked and ends the streams before the listener', async () => {
  const required = { DATABASE_URL: database.url, API_TOKENS: `ci:${'a'.repeat(32)}` }
  for (const [days, line] of [
    [undefined, /^retention is off: /],
    ['30', /^retention: scheduled, next run /],
  ] as const) {
    const lines: string[] = []
    const composed = await compose(parseEnv({ ...required, NOTE_RETENTION_DAYS: days }), {
      health: createLifecycle({ version: 'abc', process: { on: () => {} } }).health,
      report: () => {},
      log: (text) => lines.push(text),
    })
    lines.length = 0
    composed.start()
    expect(lines).toEqual([expect.stringMatching(line)])
    const { items } = composed.deps.notes.feed.subscribe(new AbortController().signal)
    for (const step of composed.beforeStop) await step.run()
    expect(await Array.fromAsync(items)).toEqual([])
    for (const step of composed.release) await step.run()
  }
}, 30_000)

function worker(mode: 'hang' | 'ok') {
  const child = Bun.spawn([process.execPath, WORKER, database.url, mode], {
    env: {},
    stdout: 'pipe',
    stderr: 'inherit',
  })
  children.push(child)
  return child
}

/** The id of the first message the process says it posted. */
async function firstPost(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let seen = ''
  for await (const chunk of stream) {
    seen += decoder.decode(chunk, { stream: true })
    const id = /post (\S+)\n/.exec(seen)?.[1]
    if (id) return id
  }
  throw new Error(`the worker ended before it posted: ${seen}`)
}

test('a worker killed mid-job: another runs it again under the same key', async () => {
  await createNote(ports(), { body: 'survives' })
  const first = worker('hang')
  const key = await firstPost(first.stdout)
  first.kill('SIGKILL')
  await first.exited
  expect((await rows())[0]).toMatchObject({ id: key, status: 'pending', attempts: 0 })

  const second = worker('ok')
  expect(await firstPost(second.stdout)).toBe(key)
  await until(
    async () => (await rows())[0]?.['status'] === 'delivered',
    'the second worker to deliver',
    30_000,
  )
  expect((await rows())[0]).toMatchObject({ id: key, status: 'delivered', attempts: 1 })
  second.kill('SIGKILL')
}, 60_000)
