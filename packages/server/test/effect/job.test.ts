import { SpanStatusCode, trace } from '@opentelemetry/api'
import { afterEach, expect, test } from 'bun:test'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import * as Tracer from 'effect/Tracer'
import { jobLayer } from '../../src/effect/index.ts'
import { tracingLayer } from '../../src/effect/tracing.ts'
import { testRuntime } from '../../src/test-kit/effect.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/telemetry.ts'

const START = '2026-03-01T10:00:00Z'
const MINUTE = 60_000
const everyMinute = Schedule.spaced(MINUTE)

let telemetry: RecordingTelemetry | undefined
afterEach(() => {
  telemetry?.stop()
  telemetry = undefined
})

/** A sink that keeps each cause as its error's message. */
function sink() {
  const told: string[] = []
  return {
    told,
    report: (cause: Cause.Cause<unknown>) =>
      Effect.sync(() => told.push((Cause.squash(cause) as Error).message)),
  }
}

test('immediate: true runs at once, then at each step of the schedule', async () => {
  let runs = 0
  const clock = await testRuntime(
    jobLayer({
      name: 'tick',
      schedule: everyMinute,
      run: Effect.sync(() => runs++),
      report: sink().report,
      immediate: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  expect(runs).toBe(1)
  await clock.advance(MINUTE - 1)
  expect(runs).toBe(1)
  await clock.advance(1)
  expect(runs).toBe(2)
  await clock.advance(MINUTE)
  expect(runs).toBe(3)
  await clock.runtime.dispose()
})

test('immediate: false waits for the first step of the schedule', async () => {
  let runs = 0
  const clock = await testRuntime(
    jobLayer({
      name: 'tick',
      schedule: everyMinute,
      run: Effect.sync(() => runs++),
      report: sink().report,
      immediate: false,
    }),
    { start: START },
  )
  await clock.advance(MINUTE - 1)
  expect(runs).toBe(0)
  await clock.advance(1)
  expect(runs).toBe(1)
  await clock.runtime.dispose()
})

test('a failure and a defect are each reported once, and the next run still happens', async () => {
  let runs = 0
  const { told, report } = sink()
  const clock = await testRuntime(
    jobLayer({
      name: 'flaky',
      schedule: everyMinute,
      run: Effect.suspend(() => {
        runs++
        if (runs === 1) return Effect.fail(new Error('typed'))
        if (runs === 2) return Effect.die(new Error('defect'))
        return Effect.void
      }),
      report,
      immediate: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  await clock.advance(MINUTE)
  await clock.advance(MINUTE)
  expect(runs).toBe(3)
  expect(told).toEqual(['typed', 'defect'])
  await clock.runtime.dispose()
})

test('a sink that dies ends neither the loop nor the job', async () => {
  let runs = 0
  const clock = await testRuntime(
    jobLayer({
      name: 'unheard',
      schedule: everyMinute,
      run: Effect.suspend(() => Effect.fail(new Error(`run ${++runs}`))),
      report: () => Effect.die(new Error('sink gone')),
      immediate: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  await clock.advance(MINUTE)
  expect(runs).toBe(2)
  await clock.runtime.dispose()
})

test('a schedule that fails ends the loop and is reported', async () => {
  let runs = 0
  const { told, report } = sink()
  const clock = await testRuntime(
    jobLayer({
      name: 'unscheduled',
      schedule: everyMinute.pipe(Schedule.tap(() => Effect.fail(new Error('no next run')))),
      run: Effect.sync(() => runs++),
      report,
      immediate: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  await clock.advance(10 * MINUTE)
  expect(runs).toBe(1)
  expect(told).toEqual(['no next run'])
  await clock.runtime.dispose()
})

test('a time limit inside a run still ends it', async () => {
  const { told, report } = sink()
  const clock = await testRuntime(
    jobLayer({
      name: 'bounded',
      schedule: everyMinute,
      run: Effect.never.pipe(Effect.timeout(1000)),
      report,
      immediate: true,
    }),
    { start: START },
  )
  await clock.advance(1000)
  expect(told).toHaveLength(1)
  await clock.runtime.dispose()
})

class Pool extends Context.Service<Pool, { readonly open: true }>()('test/job/Pool') {}

test('a dispose waits for the run under way, keeps its services, and starts none after', async () => {
  const gate = Promise.withResolvers<void>()
  const order: string[] = []
  const pool = Layer.effect(
    Pool,
    Effect.acquireRelease(Effect.succeed(Pool.of({ open: true })), () =>
      Effect.sync(() => order.push('pool released')),
    ),
  )
  const job = jobLayer({
    name: 'slow',
    schedule: everyMinute,
    run: Effect.gen(function* () {
      yield* Pool
      order.push('run started')
      yield* Effect.promise(() => gate.promise)
      order.push('run finished')
    }),
    report: sink().report,
    immediate: true,
  })
  const clock = await testRuntime(job.pipe(Layer.provide(pool)), { start: START })
  const time = await clock.run(TestClock.testClockWith(Effect.succeed))
  await clock.advance(0)

  let disposed = false
  const closing = clock.runtime.dispose().then(() => (disposed = true))
  await Effect.runPromise(time.adjust(10 * MINUTE))
  expect(disposed).toBe(false)
  expect(order).toEqual(['run started'])

  gate.resolve()
  await closing
  await Effect.runPromise(time.adjust(10 * MINUTE))
  expect(order).toEqual(['run started', 'run finished', 'pool released'])
})

test('interruptible: a drain ends the run under way, with no report and no run counted', async () => {
  telemetry = recordingTelemetry()
  const order: string[] = []
  const { told, report } = sink()
  const clock = await testRuntime(
    jobLayer({
      name: 'waiting',
      schedule: everyMinute,
      run: Effect.addFinalizer(() => Effect.sync(() => order.push('run released'))).pipe(
        Effect.andThen(Effect.never),
      ),
      report,
      immediate: true,
      interruptible: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  await clock.runtime.dispose()
  expect(order).toEqual(['run released'])
  expect(told).toEqual([])
  const points = await telemetry.metrics()
  expect(points.filter((point) => point.name.startsWith('basalt.job.'))).toEqual([])
})

test('interruptible: an interrupt of the run’s own is still reported and counted', async () => {
  telemetry = recordingTelemetry()
  const causes: Cause.Cause<unknown>[] = []
  const clock = await testRuntime(
    jobLayer({
      name: 'self',
      schedule: everyMinute,
      run: Effect.interrupt,
      report: (cause) => Effect.sync(() => causes.push(cause)),
      immediate: true,
      interruptible: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  expect(causes).toHaveLength(1)
  await clock.runtime.dispose()
  const points = await telemetry.metrics()
  expect(points.find((point) => point.name === 'basalt.job.runs')?.attributes).toEqual({
    job: 'self',
    outcome: 'error',
  })
})

test('interruptible: a finalizer that dies while the drain ends the run is reported', async () => {
  const causes: Cause.Cause<unknown>[] = []
  const clock = await testRuntime(
    jobLayer({
      name: 'leaky',
      schedule: everyMinute,
      run: Effect.addFinalizer(() => Effect.die(new Error('release failed'))).pipe(
        Effect.andThen(Effect.never),
      ),
      report: (cause) => Effect.sync(() => causes.push(cause)),
      immediate: true,
      interruptible: true,
    }),
    { start: START },
  )
  await clock.advance(0)
  await clock.runtime.dispose()
  expect(causes.map((cause) => (Cause.squash(cause) as Error).message)).toEqual(['release failed'])
})

test('a dispose between runs does not wait for the next one', async () => {
  let runs = 0
  const clock = await testRuntime(
    jobLayer({
      name: 'idle',
      schedule: everyMinute,
      run: Effect.sync(() => runs++),
      report: sink().report,
      immediate: false,
    }),
    { start: START },
  )
  const time = await clock.run(TestClock.testClockWith(Effect.succeed))
  await clock.runtime.dispose()
  await Effect.runPromise(time.adjust(10 * MINUTE))
  expect(runs).toBe(0)
})

test('each run is a root span of its own, counted and timed', async () => {
  telemetry = recordingTelemetry()
  let runs = 0
  const starter = Tracer.externalSpan({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) })
  const job = jobLayer({
    name: 'nightly',
    schedule: everyMinute,
    run: Effect.suspend(() => {
      const fails = ++runs === 2
      return Effect.sleep(1500).pipe(
        Effect.andThen(fails ? Effect.fail(new Error('boom')) : Effect.void),
        Effect.withSpan('nightly.step'),
      )
    }),
    report: sink().report,
    immediate: true,
  }).pipe(Layer.provide(Layer.parentSpan(starter)), Layer.provide(tracingLayer))
  // Started under a span of the OpenTelemetry API and under an Effect parent: neither may adopt a run.
  const clock = await trace.getTracer('test').startActiveSpan('boot', async (boot) => {
    const started = await testRuntime(job, { start: START })
    boot.end()
    return started
  })
  await clock.advance(1500)
  await clock.advance(MINUTE)
  await clock.advance(1500)
  await clock.runtime.dispose()

  const jobs = telemetry.spans.filter((span) => span.name === 'job.nightly')
  expect(jobs.map((span) => span.parentSpanId)).toEqual([undefined, undefined])
  expect(new Set(jobs.map((span) => span.traceId)).size).toBe(2)
  expect(jobs.map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR])
  const steps = telemetry.spans.filter((span) => span.name === 'nightly.step')
  expect(steps.map((span) => span.parentSpanId)).toEqual(jobs.map((span) => span.spanId))

  const points = await telemetry.metrics()
  const counted = points.filter((point) => point.name === 'basalt.job.runs')
  expect(counted.map(({ attributes, value }) => [attributes, value])).toEqual([
    [{ job: 'nightly', outcome: 'ok' }, 1],
    [{ job: 'nightly', outcome: 'error' }, 1],
  ])
  const timed = points.find((point) => point.name === 'basalt.job.duration')
  expect(timed).toMatchObject({
    unit: 'ms',
    attributes: { job: 'nightly' },
    value: { count: 2, sum: 3000 },
  })
})
