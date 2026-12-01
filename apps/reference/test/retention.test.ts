/** The scheduled job, fired by hand on fakes: nothing here waits for a clock. */
import { afterEach, expect, test } from 'bun:test'
import { retentionJob, type RetentionJob, type RetentionPorts } from '../src/jobs/retention.ts'
import { fakeNotePorts } from './support/ports.ts'

const jobs: RetentionJob[] = []
afterEach(async () => {
  for (const job of jobs.splice(0)) await job.stop()
})

function setup(overrides: Partial<RetentionPorts> = {}) {
  const ports = fakeNotePorts()
  const lines: string[] = []
  const reported: unknown[] = []
  const job = retentionJob({
    notes: ports.notes,
    clock: ports.clock,
    retentionDays: 30,
    log: (line) => lines.push(line),
    report: (error) => reported.push(error),
    ...overrides,
  })
  jobs.push(job)
  return { job, ports, lines, reported }
}

/** A delete that stays under way until `finish` is called. */
function heldDelete() {
  const gate = Promise.withResolvers<number>()
  const cutoffs: Date[] = []
  const notes = {
    deleteCreatedBefore: (cutoff: Date) => {
      cutoffs.push(cutoff)
      return gate.promise
    },
  }
  return { notes, cutoffs, finish: () => gate.resolve(0) }
}

test('a run deletes the notes older than the retention and keeps the rest', async () => {
  const { job, ports, lines } = setup()
  const now = ports.clock.now().getTime()
  const noteAt = (days: number) => ({
    id: ports.ids.next(),
    body: `${days} days old`,
    createdAt: new Date(now - days * 86_400_000),
  })
  await ports.transactions.run(async (tx) => {
    for (const days of [31, 30, 1]) await ports.notes.insert(tx, noteAt(days))
  })
  await job.trigger()
  expect((await ports.notes.list(10)).map((note) => note.body)).toEqual([
    '1 days old',
    '30 days old',
  ])
  expect(lines).toEqual(['retention: deleted 1 notes older than 30 days'])
})

test('overlapping triggers run once; the next one after it runs again', async () => {
  const held = heldDelete()
  const { job } = setup({ notes: held.notes })
  const first = job.trigger()
  const second = job.trigger()
  expect(held.cutoffs).toHaveLength(1)
  held.finish()
  await Promise.all([first, second])
  await job.trigger()
  expect(held.cutoffs).toHaveLength(2)
})

test('the schedule is 03:00 in its time zone, in winter and in summer', () => {
  const { job } = setup()
  const next = (after: string) => job.nextRun(new Date(after))?.toISOString()
  expect(next('2026-01-10T12:00:00Z')).toBe('2026-01-11T02:00:00.000Z')
  expect(next('2026-07-10T12:00:00Z')).toBe('2026-07-11T01:00:00.000Z')
})

test('follows the schedule only between start and stop', async () => {
  const { job, lines } = setup()
  expect(job.scheduled()).toBe(false)
  job.start()
  expect(job.scheduled()).toBe(true)
  // From the manual clock's 2026-03-01T10:00Z.
  expect(lines).toEqual(['retention: scheduled, next run 2026-03-02T02:00:00.000Z'])
  await job.stop()
  expect(job.scheduled()).toBe(false)
})

test('stop waits for the run under way', async () => {
  const held = heldDelete()
  const { job } = setup({ notes: held.notes })
  const run = job.trigger()
  let stopped = false
  const stop = job.stop().then(() => (stopped = true))
  await Bun.sleep(1)
  expect(stopped).toBe(false)
  held.finish()
  await Promise.all([run, stop])
  expect(stopped).toBe(true)
})

test('a failed run is reported and does not stop the next', async () => {
  const failure = new Error('database gone')
  const { job, reported } = setup({
    notes: { deleteCreatedBefore: () => Promise.reject(failure) },
  })
  await job.trigger()
  await job.trigger()
  expect(reported).toEqual([failure, failure])
})
