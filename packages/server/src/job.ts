/**
 * A named job without Effect: a loop on an interval, a cron line or a computed delay, each run a trace of its own,
 * counted and timed as `jobLayer` does. Needs Bun (`Bun.cron.parse` reads the cron line).
 */
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api'

/** Milliseconds, up to an hour: the SDK's default buckets stop at ten seconds. */
export const DURATION_BOUNDARIES = [
  10, 50, 100, 500, 1000, 5000, 10_000, 30_000, 60_000, 300_000, 900_000, 3_600_000,
]

/** The longest delay a timer holds: a longer one fires at once, so a long wait is taken in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * number: milliseconds from the end of one run to the start of the next; string: a cron line or nickname, read in UTC;
 * function: milliseconds to wait, given the last run's value (`undefined` before the first run and after a failed
 * one) and now.
 */
export type JobSchedule<T> = number | string | ((last: T | undefined, now: Date) => number)

export type JobOptions<T> = {
  /** a fixed string, never an id: the span is `job.<name>`, and `<name>` the `job` attribute of both metrics */
  readonly name: string
  readonly schedule: JobSchedule<T>
  /** one run; a rejection is reported and the loop goes on */
  readonly run: () => Promise<T>
  /** the sink of a failed run's error, called once, inside the run's span; a throw of its own is dropped */
  readonly report: (error: unknown) => void
  /** true runs once at start and then follows the schedule; default false */
  readonly immediate?: boolean
  /** the clock the schedule reads; default `() => new Date()` */
  readonly now?: () => Date
}

export type Job = {
  /** Starts no run after it and resolves when the run under way has settled. Never rejects; a second call returns the same promise. */
  stop(): Promise<void>
}

const errorType = (error: unknown) => (error instanceof Error ? error.name : '_OTHER')

/** A run in a root span, counted and timed; `onError` hears a failure inside the span before it ends. */
async function instrumentedRun<T>(
  name: string,
  run: () => Promise<T>,
  onError?: (error: unknown) => void,
): Promise<T> {
  // Made at each run, not kept: an instrument made before `startTelemetry` stays silent for good, and the SDK hands
  // back the one it already has for a name.
  const meter = metrics.getMeter('basalt-server')
  const runs = meter.createCounter('basalt.job.runs')
  const duration = meter.createHistogram('basalt.job.duration', {
    unit: 'ms',
    advice: { explicitBucketBoundaries: DURATION_BOUNDARIES },
  })
  const started = performance.now()
  let outcome = 'ok'
  try {
    return await trace
      .getTracer('basalt-server')
      .startActiveSpan(`job.${name}`, { root: true }, async (span) => {
        try {
          return await run()
        } catch (error) {
          outcome = 'error'
          span.recordException(error instanceof Error ? error : String(error))
          span.setAttribute('error.type', errorType(error))
          span.setStatus({ code: SpanStatusCode.ERROR })
          onError?.(error)
          throw error
        } finally {
          span.end()
        }
      })
  } finally {
    duration.record(performance.now() - started, { job: name })
    runs.add(1, { job: name, outcome })
  }
}

/**
 * One run of `run` in a span `job.<name>` of a trace of its own, active while it runs. A throw is recorded on the
 * span and rethrown. Records `basalt.job.duration` and `basalt.job.runs`.
 */
export function runJob<T>(name: string, run: () => Promise<T>): Promise<T> {
  return instrumentedRun(name, run)
}

function delayOf<T>(schedule: JobSchedule<T>): (last: T | undefined, now: Date) => number {
  if (typeof schedule === 'number') return () => schedule
  if (typeof schedule === 'function') return schedule
  const next = (now: Date) => Bun.cron.parse(schedule, now, { tz: 'UTC' })
  if (next(new Date()) === null)
    throw new Error(`startJob: the cron line "${schedule}" never matches`)
  return (_last, now) => {
    const at = next(now)
    if (at === null) throw new Error(`startJob: the cron line "${schedule}" never matches`)
    return at.getTime() - now.getTime()
  }
}

/**
 * Runs `run` on `schedule` until `stop()`: the next delay is computed when a run settles, so runs never overlap.
 * A failure is reported once and never ends the loop; a schedule that throws or answers no finite number ends it,
 * and is reported. Throws on an empty name or a cron line Bun refuses. The timer is unref'd: a job alone does not
 * keep the process alive. Register `job.stop` as a drain step.
 */
export function startJob<T>(options: JobOptions<T>): Job {
  const { name, schedule, run, report, immediate = false, now = () => new Date() } = options
  if (name.trim() === '') throw new Error('startJob: the name is empty')
  const delay = delayOf(schedule)

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined

  // A sink that fails itself ends neither the loop nor the run's own error.
  const tell = async (failure: unknown) => {
    try {
      // a sink typed to return nothing may still be async, and its rejection is dropped too
      await Promise.resolve(report(failure))
    } catch {
      // dropped
    }
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      wake = resolve
      let left = ms
      const step = () => {
        const chunk = Math.min(left, MAX_TIMER_MS)
        left -= chunk
        timer = setTimeout(left > 0 ? step : resolve, chunk)
        timer.unref()
      }
      step()
    })

  const loop = (async () => {
    let last: T | undefined
    let first = immediate
    for (;;) {
      if (stopped) return
      if (!first) {
        let ms: number
        try {
          ms = delay(last, now())
        } catch (error) {
          void tell(error)
          return
        }
        if (!Number.isFinite(ms)) {
          void tell(new Error(`startJob: the schedule of "${name}" answered ${ms}`))
          return
        }
        await sleep(Math.max(0, ms))
        if (stopped) return
      }
      first = false
      try {
        last = await instrumentedRun(name, run, tell)
      } catch {
        last = undefined
      }
    }
  })()

  let stopping: Promise<void> | undefined
  return {
    stop() {
      stopping ??= (() => {
        stopped = true
        clearTimeout(timer)
        wake?.()
        // `loop` never rejects: every await in it sits in a try or cannot fail.
        return loop
      })()
      return stopping
    },
  }
}
