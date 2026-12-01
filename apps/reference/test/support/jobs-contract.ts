/** What every Jobs implementation does: the fake and the adapter run this one suite. */
import { until } from 'basalt-server/test'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { Jobs } from '../../src/ports/jobs.ts'
import type { Transactions } from '../../src/ports/transactions.ts'

export type JobsHarness<Tx> = {
  readonly jobs: Jobs<Tx>
  readonly transactions: Transactions<Tx>
  /** Lets the implementation make progress: the fake runs what is due, a real worker gets time. */
  step(): Promise<void>
}

/** Long enough for a real worker to have taken a due job, had there been one. */
const SETTLE_MS = 1500

export function jobsContract<Tx>(open: () => Promise<JobsHarness<Tx>>) {
  let harness: JobsHarness<Tx>
  let queue: string
  let count = 0

  beforeEach(async () => {
    harness = await open()
    queue = `contract-${++count}`
  }, 30_000)

  afterEach(async () => {
    await harness.jobs.stop()
  }, 30_000)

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
    harness.transactions.run((tx) => harness.jobs.enqueue(tx, name, data, options))

  async function collect(name = queue) {
    const seen: unknown[] = []
    await harness.jobs.work(name, async (data) => {
      seen.push(data)
    })
    return seen
  }

  test('a committed job reaches the worker, a rolled back one never does', async () => {
    const seen = await collect()
    const rolledBack = await harness.transactions
      .run(async (tx) => {
        await harness.jobs.enqueue(tx, queue, { n: 1 })
        throw new Error('rolled back')
      })
      .catch((error: unknown) => error)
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
    await harness.jobs.work(queue, async () => {
      times.push(Date.now())
    })
    const startAfter = new Date(Date.now() + 2000)
    await enqueue({ n: 1 }, { startAfter })
    await progress(() => times.length > 0)
    // A database and a process may disagree by a few milliseconds.
    expect(times[0]).toBeGreaterThanOrEqual(startAfter.getTime() - 100)
  }, 30_000)

  test('a handler that throws gets the same job again, until it ends well', async () => {
    const seen: unknown[] = []
    await harness.jobs.work(queue, async (data) => {
      seen.push(data)
      if (seen.length === 1) throw new Error('first run fails')
    })
    await enqueue({ n: 1 })
    await progress(() => seen.length > 1)
    await settle()
    expect(seen).toEqual([{ n: 1 }, { n: 1 }])
  }, 30_000)

  test('stop waits for the running handler and takes no further job', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const ended: unknown[] = []
    await harness.jobs.work(queue, async (data) => {
      started.resolve()
      await release.promise
      ended.push(data)
    })
    await enqueue({ n: 1 })
    await enqueue({ n: 2 })
    const stepping = harness.step()
    await started.promise
    let stopped = false
    const stopping = harness.jobs.stop().finally(() => {
      stopped = true
    })
    await Bun.sleep(200)
    expect(stopped).toBe(false)
    release.resolve()
    await Promise.all([stopping, stepping])
    await Bun.sleep(SETTLE_MS)
    expect(ended).toEqual([{ n: 1 }])
  }, 30_000)

  test('a schedule gives the worker an empty job', async () => {
    const seen = await collect()
    await harness.jobs.schedule(queue, '* * * * * *')
    await progress(() => seen.length > 0)
    expect(seen[0]).toEqual({})
  }, 30_000)
}
