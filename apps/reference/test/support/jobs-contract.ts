/** What every Jobs implementation does: the fake and the adapter run this one suite. */
import { until } from 'basalt-server/test'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import type * as ManagedRuntime from 'effect/ManagedRuntime'
import { Transactions } from '../../src/services/db.ts'
import { Jobs } from '../../src/services/jobs.ts'

export type JobsHarness = {
  readonly runtime: ManagedRuntime.ManagedRuntime<Jobs | Transactions, unknown>
  /** Lets the implementation make progress: the fake runs what is due, a real worker gets time. */
  step(): Promise<void>
}

/** Long enough for a real worker to have taken a due job, had there been one. */
const SETTLE_MS = 1500

export function jobsContract(open: () => Promise<JobsHarness>) {
  let harness: JobsHarness
  let queue: string
  let count = 0

  beforeEach(async () => {
    harness = await open()
    queue = `contract-${++count}`
  }, 30_000)

  afterEach(async () => {
    await harness.runtime.dispose()
  }, 30_000)

  const run = <A, E>(program: Effect.Effect<A, E, Jobs | Transactions>) =>
    harness.runtime.runPromise(program)

  /** Steps the implementation until `done`. */
  const progress = (done: () => boolean, label = 'the queue to run the job') =>
    until(
      async () => {
        if (!done()) await harness.step()
        return done()
      },
      label,
      20_000,
    )

  async function settle(): Promise<void> {
    const end = performance.now() + SETTLE_MS
    await progress(() => performance.now() > end, 'the queue to settle')
  }

  const enqueue = (data: Record<string, number>, options?: { startAfter: Date }, name = queue) =>
    run(
      Transactions.use((transactions) =>
        transactions.run(Jobs.use((jobs) => jobs.enqueue(name, data, options))),
      ),
    )

  const work = (handler: (data: unknown) => Effect.Effect<void, Error>, name = queue) =>
    run(Jobs.use((jobs) => jobs.work(name, handler)))

  async function collect(name = queue) {
    const seen: unknown[] = []
    await work((data) => Effect.sync(() => void seen.push(data)), name)
    return seen
  }

  test('a committed job reaches the worker, a rolled back one never does', async () => {
    const seen = await collect()
    const rolledBack = await run(
      Transactions.use((transactions) =>
        transactions.run(
          Effect.andThen(
            Jobs.use((jobs) => jobs.enqueue(queue, { n: 1 })),
            Effect.fail(new Error('rolled back')),
          ),
        ),
      ),
    ).catch((error: unknown) => error)
    expect(rolledBack).toEqual(new Error('rolled back'))
    await enqueue({ n: 2 })
    await progress(() => seen.length > 0)
    await settle()
    expect(seen).toEqual([{ n: 2 }])
  }, 30_000)

  test('a job waits for its worker, and a worker gets only its own queue', async () => {
    await enqueue({ n: 1 })
    await enqueue({ n: 2 }, undefined, `${queue}-other`)
    await harness.step()
    const seen = await collect()
    await progress(() => seen.length > 0)
    await settle()
    expect(seen).toEqual([{ n: 1 }])
  }, 30_000)

  test('a delayed job does not run before its time', async () => {
    const times: number[] = []
    await work(() => Effect.sync(() => void times.push(Date.now())))
    const startAfter = new Date(Date.now() + 2000)
    await enqueue({ n: 1 }, { startAfter })
    await progress(() => times.length > 0)
    // A database and a process may disagree by a few milliseconds.
    expect(times[0]).toBeGreaterThanOrEqual(startAfter.getTime() - 100)
  }, 30_000)

  test('a handler that fails gets the same job again, until it ends well', async () => {
    const seen: unknown[] = []
    await work((data) =>
      Effect.suspend(() => {
        seen.push(data)
        return seen.length === 1 ? Effect.fail(new Error('first run fails')) : Effect.void
      }),
    )
    await enqueue({ n: 1 })
    await progress(() => seen.length > 1)
    await settle()
    expect(seen).toEqual([{ n: 1 }, { n: 1 }])
  }, 30_000)
}
