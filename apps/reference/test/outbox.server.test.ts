/** The outbox on a real Postgres with the real job queue, in a database of this file. */
import { createFeed } from 'basalt-server/elysia'
import { startTestDatabase, type TestDatabase, until } from 'basalt-server/test'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as SqlClient from 'effect/sql/SqlClient'
import { fileURLToPath } from 'node:url'
import { NOTE_CREATED_MESSAGE, type Note } from '../src/core/notes.ts'
import { DELIVERY_QUEUE } from '../src/core/outbox.ts'
import { noteEvents } from '../src/http/notes.ts'
import { Transactions } from '../src/services/db.ts'
import { Ids } from '../src/services/ids.ts'
import { Jobs } from '../src/services/jobs.ts'
import { servicesLayer } from '../src/services/layer.ts'
import { createNote, NoteStore } from '../src/services/notes.ts'
import { OutboxStore } from '../src/services/outbox.ts'
import { migrate, testJobsLayer } from './support/jobs.ts'

const WORKER = fileURLToPath(new URL('support/delivery-worker.ts', import.meta.url))

let database: TestDatabase
const children: Bun.Subprocess[] = []

const storesLayer = (url: string) =>
  Layer.mergeAll(
    NoteStore.layer,
    OutboxStore.layer,
    Ids.layer,
    noteEvents(createFeed<Note>()),
  ).pipe(Layer.provideMerge(testJobsLayer(url)))

let runtime: ManagedRuntime.ManagedRuntime<Layer.Success<ReturnType<typeof storesLayer>>, unknown>
const run = <A, E>(program: Effect.Effect<A, E, Layer.Success<ReturnType<typeof storesLayer>>>) =>
  runtime.runPromise(program)

beforeAll(async () => {
  database = await startTestDatabase()
  await migrate(database.url)
  runtime = ManagedRuntime.make(storesLayer(database.url))
}, 60_000)

beforeEach(async () => {
  await run(
    SqlClient.SqlClient.use((sql) =>
      Effect.andThen(
        sql`truncate reference.notes, reference.outbox`,
        sql`delete from reference.job where name = ${DELIVERY_QUEUE}`,
      ),
    ),
  )
})

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL')
  await runtime?.dispose()
  await database?.stop()
})

const counts = () =>
  run(
    SqlClient.SqlClient.use(
      (sql) => sql`
        select (select count(*)::int from reference.notes) as notes,
          (select count(*)::int from reference.outbox) as messages,
          (select count(*)::int from reference.job where name = ${DELIVERY_QUEUE}) as jobs`,
    ),
  ).then(([row]) => row)

const rows = () =>
  run(
    SqlClient.SqlClient.use(
      (sql) => sql`select id, status, attempts, jsonb_typeof(body) as body from reference.outbox`,
    ),
  )

test('a note commits with one outbox row and one job', async () => {
  await run(createNote({ body: 'kept' }))
  expect(await counts()).toEqual({ notes: 1, messages: 1, jobs: 1 })
  const [row] = await rows()
  expect(row).toMatchObject({ status: 'pending', attempts: 0, body: 'object' })
  const stored = await run(OutboxStore.use((store) => store.find(String(row?.['id']))))
  expect(stored?.body).toEqual(NOTE_CREATED_MESSAGE.body)
})

test('a failure after every insert leaves no note, row or job', async () => {
  const failing = Effect.gen(function* () {
    const jobs = yield* Jobs
    return Jobs.of({
      ...jobs,
      enqueue: (...args) => Effect.andThen(jobs.enqueue(...args), Effect.die(new Error('forced'))),
    })
  })
  const program = Effect.provideServiceEffect(createNote({ body: 'lost' }), Jobs, failing)
  expect(await run(program).catch((error: unknown) => error)).toEqual(new Error('forced'))
  expect(await counts()).toEqual({ notes: 0, messages: 0, jobs: 0 })
})

test('an attempt is recorded once, and only on a pending row', async () => {
  await run(createNote({ body: 'kept' }))
  const id = String((await rows())[0]?.['id'])
  const next = new Date('2026-03-01T10:00:00.000Z')
  const fail = (attempts: number, status: 'pending' | 'failed') =>
    run(
      Transactions.use((transactions) =>
        transactions.run(
          OutboxStore.use((store) =>
            store.recordFailure(id, { attempts, status, nextAttemptAt: next }),
          ),
        ),
      ),
    )
  const store = <A>(use: (rows: OutboxStore['Service']) => Effect.Effect<A>) =>
    run(OutboxStore.use(use))

  expect(await fail(1, 'pending')).toBe(true)
  expect(await fail(1, 'pending')).toBe(false)
  expect(await store((rows) => rows.find(id))).toMatchObject({ attempts: 1, nextAttemptAt: next })
  await store((rows) => rows.markDelivered(id, next))
  expect(await store((rows) => rows.find(id))).toMatchObject({
    status: 'delivered',
    attempts: 2,
    deliveredAt: next,
  })
  expect(await fail(3, 'failed')).toBe(false)
  await store((rows) => rows.markDelivered(id, new Date()))
  expect(await store((rows) => rows.find(id))).toMatchObject({ attempts: 2, deliveredAt: next })
  expect(await store((rows) => rows.find(crypto.randomUUID()))).toBeUndefined()
})

test('releasing the runtime lets the running delivery finish before it closes the pool', async () => {
  const posted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  const gateway = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch() {
      posted.resolve()
      await answer.promise
      return new Response(null, { status: 202 })
    },
  })
  const app = ManagedRuntime.make(
    servicesLayer({
      databaseUrl: database.url,
      databasePoolMax: 2,
      jobsPoolMax: 2,
      gateway: { url: gateway.url.origin, token: 'secret-token' },
    }).pipe(Layer.provideMerge(noteEvents(createFeed<Note>()))),
  )
  try {
    await app.runPromise(createNote({ body: 'in flight' }))
    await posted.promise
    let released = false
    const releasing = app.dispose().finally(() => {
      released = true
    })
    await Bun.sleep(200)
    expect(released).toBe(false)
    answer.resolve()
    await releasing
    // Delivered: the mark was written, so the pool was still open when the handler ended.
    expect((await rows())[0]).toMatchObject({ status: 'delivered', attempts: 1 })
  } finally {
    answer.resolve()
    await gateway.stop(true)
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
  await run(createNote({ body: 'survives' }))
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
