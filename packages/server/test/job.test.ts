import { SpanStatusCode, trace } from '@opentelemetry/api'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { runJob, startJob, type Job } from '../src/job.ts'
import { manualClock } from '../src/test-kit/clock.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../src/test-kit/telemetry.ts'
import { until } from '../src/test-kit/until.ts'

let recording: RecordingTelemetry
let job: Job | undefined

beforeEach(() => {
  recording = recordingTelemetry()
})

afterEach(async () => {
  await job?.stop()
  job = undefined
  recording.stop()
})

const point = async (name: string, attributes: Record<string, string>) =>
  (await recording.metrics()).find(
    (metric) =>
      metric.name === name &&
      Object.entries(attributes).every(([key, value]) => metric.attributes[key] === value),
  )

test('a run is one root span, one count and one duration point', async () => {
  let runs = 0
  // Started under an active span, as a boot step does: the run is still a trace of its own.
  job = trace.getTracer('test').startActiveSpan('boot', (boot) => {
    try {
      return startJob({
        name: 'tick',
        schedule: 1_000_000,
        immediate: true,
        run: async () => ++runs,
        report: () => {
          throw new Error('nothing failed')
        },
      })
    } finally {
      boot.end()
    }
  })
  await until(() => recording.spans.some((span) => span.name === 'job.tick'), 'the first run')
  expect(recording.spans.find((span) => span.name === 'job.tick')).toMatchObject({
    parentSpanId: undefined,
    status: { code: SpanStatusCode.UNSET },
  })
  expect(await point('basalt.job.runs', { job: 'tick', outcome: 'ok' })).toMatchObject({ value: 1 })
  const duration = await point('basalt.job.duration', { job: 'tick' })
  expect(duration).toMatchObject({ unit: 'ms', value: { count: 1 } })
  expect(duration?.value).toMatchObject({
    buckets: {
      boundaries: [
        10, 50, 100, 500, 1000, 5000, 10_000, 30_000, 60_000, 300_000, 900_000, 3_600_000,
      ],
    },
  })
})

test('a throw is reported once, counted as an error, and the next run still happens', async () => {
  const told: unknown[] = []
  let runs = 0
  job = startJob({
    name: 'flaky',
    schedule: 5,
    immediate: true,
    run: async () => {
      if (++runs === 1) throw new TypeError('refused')
      return runs
    },
    report: (error) => told.push(error),
  })
  await until(() => runs >= 2 && recording.spans.length >= 2, 'a run after the failure')
  expect(told).toHaveLength(1)
  expect(told[0]).toBeInstanceOf(TypeError)
  const [failed] = recording.spans
  expect(failed?.status).toEqual({ code: SpanStatusCode.ERROR })
  expect(failed?.attributes).toEqual({ 'error.type': 'TypeError' })
  expect(failed?.events).toMatchObject([{ name: 'exception' }])
  expect(await point('basalt.job.runs', { job: 'flaky', outcome: 'error' })).toMatchObject({
    value: 1,
  })
  expect(await point('basalt.job.runs', { job: 'flaky', outcome: 'ok' })).toBeDefined()
})

test.each([
  ['a subclass that sets no name', new (class StoreError extends Error {})(), 'StoreError'],
  ['a DOMException', new DOMException('slow', 'TimeoutError'), 'TimeoutError'],
])('records %s as error.type', async (_name, thrown, type) => {
  await expect(runJob('typed', () => Promise.reject(thrown))).rejects.toBe(thrown)
  expect(recording.spans[0]?.attributes).toEqual({ 'error.type': type })
})

test("report runs inside the failed run's span", async () => {
  let active: string | undefined
  job = startJob({
    name: 'traced',
    schedule: 1_000_000,
    immediate: true,
    run: () => Promise.reject(new Error('refused')),
    report: () => {
      active = trace.getActiveSpan()?.spanContext().spanId
    },
  })
  await until(() => recording.spans.length === 1, 'the failed run')
  expect(active).toBe(recording.spans[0]?.spanId)
})

test('a report that throws or rejects is dropped and the loop goes on', async () => {
  let runs = 0
  let told = 0
  job = startJob({
    name: 'sink',
    schedule: 5,
    immediate: true,
    run: async () => {
      runs++
      throw 'refused'
    },
    report: () => {
      told++
      if (told === 1) throw new Error('sink down')
      return Promise.reject(new Error('sink down')) as unknown as void
    },
  })
  await until(() => runs >= 3, 'three runs')
  expect(told).toBeGreaterThanOrEqual(2)
  expect(recording.spans[0]?.attributes).toEqual({ 'error.type': '_OTHER' })
})

test('a cron line is read in UTC from now: the delay is the time to its next match', async () => {
  const clock = manualClock('2026-10-15T03:29:59.950Z')
  let runs = 0
  job = startJob({
    name: 'nightly',
    schedule: '30 3 * * *',
    now: clock.now,
    run: async () => ++runs,
    report: () => {},
  })
  await Bun.sleep(20)
  expect(runs).toBe(0)
  await until(() => runs === 1, 'the run at 03:30')
})

test('a delay function gets the last value, undefined before the first run and after a failed one', async () => {
  const clock = manualClock('2026-10-15T03:00:00Z')
  const seen: [number | undefined, string][] = []
  let runs = 0
  job = startJob<number>({
    name: 'adaptive',
    schedule: (last, now) => {
      seen.push([last, now.toISOString()])
      return 5
    },
    now: clock.now,
    run: async () => {
      if (++runs === 2) throw new Error('refused')
      return runs
    },
    report: () => {},
  })
  await until(() => runs >= 3, 'three runs')
  expect(seen.slice(0, 3)).toEqual([
    [undefined, '2026-10-15T03:00:00.000Z'],
    [1, '2026-10-15T03:00:00.000Z'],
    [undefined, '2026-10-15T03:00:00.000Z'],
  ])
})

test('a run never overlaps the next: the delay starts when it settles', async () => {
  let running = 0
  let overlapped = false
  let runs = 0
  job = startJob({
    name: 'slow',
    schedule: 1,
    immediate: true,
    run: async () => {
      if (++running > 1) overlapped = true
      await Bun.sleep(20)
      running--
      runs++
    },
    report: () => {},
  })
  await until(() => runs >= 3, 'three runs')
  expect(overlapped).toBe(false)
})

test('stop() resolves after the run under way, starts no run after it, and is the same promise twice', async () => {
  const release = Promise.withResolvers<void>()
  let started = 0
  let settled = false
  job = startJob({
    name: 'draining',
    schedule: 1,
    immediate: true,
    run: async () => {
      started++
      await release.promise
      settled = true
    },
    report: () => {},
  })
  await until(() => started === 1, 'the run to start')
  const first = job.stop()
  expect(job.stop()).toBe(first)
  await Bun.sleep(30)
  expect(settled).toBe(false)
  release.resolve()
  await first
  expect(settled).toBe(true)
  await Bun.sleep(30)
  expect(started).toBe(1)
})

test('stop() while waiting ends the wait at once and starts no run', async () => {
  let runs = 0
  job = startJob({
    name: 'waiting',
    schedule: 1_000_000,
    run: async () => ++runs,
    report: () => {},
  })
  await job.stop()
  expect(runs).toBe(0)
})

test('a schedule that throws or answers no number is reported and ends the loop', async () => {
  const told: unknown[] = []
  let runs = 0
  const throwing = startJob({
    name: 'bad-delay',
    schedule: () => {
      throw new Error('no delay')
    },
    run: async () => ++runs,
    report: (error) => told.push(error),
  })
  await throwing.stop()
  const nan = startJob({
    name: 'nan-delay',
    schedule: () => Number.NaN,
    run: async () => ++runs,
    report: (error) => told.push(error),
  })
  await nan.stop()
  await until(() => told.length === 2, 'both reports')
  expect(runs).toBe(0)
})

test('a delay over the longest timer waits in steps instead of firing at once', async () => {
  let runs = 0
  job = startJob({
    name: 'yearly',
    schedule: () => 2 ** 31 + 10,
    run: async () => ++runs,
    report: () => {},
  })
  await Bun.sleep(50)
  expect(runs).toBe(0)
})

test('throws at start on an empty name or a cron line Bun refuses', () => {
  const base = { run: async () => 1, report: () => {} }
  expect(() => startJob({ ...base, name: ' ', schedule: 1 })).toThrow('the name is empty')
  expect(() => startJob({ ...base, name: 'bad', schedule: 'not a cron line' })).toThrow()
  expect(() => startJob({ ...base, name: 'never', schedule: '0 0 30 2 *' })).toThrow(
    'never matches',
  )
})

test('runJob nests child spans under a root span of its own and rethrows a failure', async () => {
  const result = await trace.getTracer('test').startActiveSpan('caller', async (caller) => {
    try {
      return await runJob('one-off', async () => {
        await trace.getTracer('test').startActiveSpan('child', async (child) => child.end())
        return 7
      })
    } finally {
      caller.end()
    }
  })
  expect(result).toBe(7)
  const root = recording.spans.find((span) => span.name === 'job.one-off')
  const child = recording.spans.find((span) => span.name === 'child')
  expect(root?.parentSpanId).toBeUndefined()
  expect(child?.parentSpanId).toBe(root?.spanId)

  const thrown = new RangeError('refused')
  await expect(runJob('one-off', () => Promise.reject(thrown))).rejects.toBe(thrown)
  expect(await point('basalt.job.runs', { job: 'one-off', outcome: 'error' })).toMatchObject({
    value: 1,
  })
})
