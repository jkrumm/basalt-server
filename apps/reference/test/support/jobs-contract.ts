/** What every Jobs implementation does: the fake and the adapter run this one suite. */
import { until } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import type * as ManagedRuntime from 'effect/ManagedRuntime'
import { Transactions } from 'basalt-server/effect'
import { Jobs } from '../../src/services/jobs.ts'

export type JobsHarness = {
  readonly runtime: ManagedRuntime.ManagedRuntime<Jobs | Transactions, unknown>
  /** Lets the implementation make progress: the fake runs what is due, a real worker gets time. */
  step(): Promise<void>
}

/** Long enough for a real worker to have taken a due job, had there been one. */
const SETTLE_MS = 1500

/** What a case does with one harness and its queue. */
function drive(harness: JobsHarness, queue: string) {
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

  return { step: () => harness.step(), queue, run, progress, settle, enqueue, work, collect }
}

export function jobsContract(open: () => Promise<JobsHarness>) {
  let count = 0

  /**
   * One case on a harness and a queue of its own, so the cases run at once: most of each is waiting for the queue to
   * settle.
   */
  const contract = (name: string, body: (jobs: ReturnType<typeof drive>) => Promise<void>) =>
    test.concurrent(
      name,
      async () => {
        const harness = await open()
        try {
          await body(drive(harness, `contract-${++count}`))
        } finally {
          await harness.runtime.dispose()
        }
      },
      // Opening, the case and the release share this one, and the cases beside it slow each.
      60_000,
    )

  contract('a committed job reaches the worker, a rolled back one never does', async (jobs) => {
    const { queue, run, progress, settle, enqueue, collect } = jobs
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
  })

  contract('a job waits for its worker, and a worker gets only its own queue', async (jobs) => {
    const { queue, progress, settle, enqueue, collect } = jobs
    await enqueue({ n: 1 })
    await enqueue({ n: 2 }, undefined, `${queue}-other`)
    await jobs.step()
    const seen = await collect()
    await progress(() => seen.length > 0)
    await settle()
    expect(seen).toEqual([{ n: 1 }])
  })

  contract('a delayed job does not run before its time', async (jobs) => {
    const { progress, enqueue, work } = jobs
    const times: number[] = []
    await work(() => Effect.sync(() => void times.push(Date.now())))
    const startAfter = new Date(Date.now() + 2000)
    await enqueue({ n: 1 }, { startAfter })
    await progress(() => times.length > 0)
    // A database and a process may disagree by a few milliseconds.
    expect(times[0]).toBeGreaterThanOrEqual(startAfter.getTime() - 100)
  })

  contract('a handler that fails gets the same job again, until it ends well', async (jobs) => {
    const { progress, settle, enqueue, work } = jobs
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
  })
}
