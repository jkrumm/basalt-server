/** The Jobs contract on pg-boss, in a database of this file. */
import { startTestDatabase, type TestDatabase, until } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as SqlClient from 'effect/sql/SqlClient'
import { Transactions } from 'basalt-server/effect'
import { Jobs } from '../src/services/jobs.ts'
import { jobsContract } from './support/jobs-contract.ts'
import { migrate, testJobsLayer } from './support/jobs.ts'
import { keptLines } from './support/services.ts'

let database: TestDatabase

beforeAll(async () => {
  database = await startTestDatabase()
  await migrate(database.url)
}, 60_000)

afterAll(async () => {
  await database?.stop()
})

test('a queue that cannot be created fails every enqueue, none from a cache', async () => {
  const runtime = ManagedRuntime.make(testJobsLayer(database.url))
  const refused = () =>
    runtime
      .runPromise(
        Transactions.use((transactions) =>
          transactions.run(Jobs.use((jobs) => jobs.enqueue('not a queue name', {}))),
        ),
      )
      .catch((error: unknown) => String(error))
  try {
    expect(await refused()).toMatch(/name/i)
    expect(await refused()).toMatch(/name/i)
  } finally {
    await runtime.dispose()
  }
}, 30_000)

test('releasing the runtime waits for the running handler and takes no further job', async () => {
  const runtime = ManagedRuntime.make(testJobsLayer(database.url))
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const ended: unknown[] = []
  await runtime.runPromise(
    Jobs.use((jobs) =>
      jobs.work('held', (data) =>
        Effect.andThen(
          Effect.promise(() => {
            started.resolve()
            return release.promise
          }),
          Effect.sync(() => void ended.push(data)),
        ),
      ),
    ),
  )
  const enqueue = (n: number) =>
    runtime.runPromise(
      Transactions.use((transactions) =>
        transactions.run(Jobs.use((jobs) => jobs.enqueue('held', { n }))),
      ),
    )
  await enqueue(1)
  await enqueue(2)
  await started.promise
  let disposed = false
  const disposing = runtime.dispose().finally(() => {
    disposed = true
  })
  await Bun.sleep(200)
  expect(disposed).toBe(false)
  release.resolve()
  await disposing
  // Two polls of the test queue (0.5 s): a worker that took the second job would have ended it by now.
  await Bun.sleep(1000)
  expect(ended).toEqual([{ n: 1 }])
}, 30_000)

test('an error of the queue in the background is reported as a line, and the process lives on', async () => {
  const own = await startTestDatabase()
  const logged = keptLines()
  try {
    await migrate(own.url)
    const runtime = ManagedRuntime.make(testJobsLayer(own.url).pipe(Layer.provide(logged.layer)))
    try {
      await runtime.runPromise(Jobs.use((jobs) => jobs.work('polled', () => Effect.void)))
      // The worker's next poll finds no table.
      await runtime.runPromise(SqlClient.SqlClient.use((sql) => sql`DROP SCHEMA reference CASCADE`))
      await until(() => logged.lines.some((line) => line.startsWith('failed: ')), 'the error line')
    } finally {
      await runtime.dispose().catch(() => {})
    }
  } finally {
    await own.stop()
  }
}, 30_000)

jobsContract(async () => ({
  runtime: ManagedRuntime.make(testJobsLayer(database.url)),
  step: () => Bun.sleep(100),
}))
