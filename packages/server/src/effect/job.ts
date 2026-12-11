/**
 * A background job as a layer: one forked fiber that follows a Schedule while the runtime lives. Each run is a trace of
 * its own, counted and timed, and a failed one goes to the caller's sink once. Nothing here logs or retries.
 */
import { metrics } from '@opentelemetry/api'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import type * as Schedule from 'effect/Schedule'

export type JobOptions<E, R, ScheduleError, ScheduleServices, ReportServices> = {
  /** a fixed string, never an id: the span is `job.<name>`, and `<name>` the `job` attribute of both metrics */
  readonly name: string
  /** when the runs happen: `Schedule.cron`, `spaced`, `fixed` or one of your own */
  readonly schedule: Schedule.Schedule<unknown, unknown, ScheduleError, ScheduleServices>
  /** one run, in a scope of its own */
  readonly run: Effect.Effect<unknown, E, R>
  /** the sink of a failed run's cause, called once, inside the run's span */
  readonly report: (cause: Cause.Cause<unknown>) => Effect.Effect<unknown, never, ReportServices>
  /** true lets a drain end the run under way: its finalizers run, and it is neither reported nor counted */
  readonly interruptible?: boolean
  /** true runs once at start and then follows the schedule; false waits for the schedule's first step */
  readonly immediate: boolean
}

/** Milliseconds, up to an hour: the SDK's default buckets stop at ten seconds. */
const DURATION_BOUNDARIES = [
  10, 50, 100, 500, 1000, 5000, 10_000, 30_000, 60_000, 300_000, 900_000, 3_600_000,
]

/**
 * Runs `run` on `schedule` until the layer's scope closes, and starts no run after that. A run is uninterruptible, so
 * closing the scope waits for the one under way; with `interruptible` it ends it. A failure or defect never ends the
 * loop.
 */
export const jobLayer = <E, R, ScheduleError, ScheduleServices, ReportServices>({
  name,
  schedule,
  run,
  report,
  immediate,
  interruptible = false,
}: JobOptions<E, R, ScheduleError, ScheduleServices, ReportServices>) =>
  Layer.effectDiscard(
    Effect.flatMap(Effect.scope, (scope) => {
      // Made as the layer is built, so after `startTelemetry`: an instrument made at import stays silent.
      const meter = metrics.getMeter('basalt-server')
      const runs = meter.createCounter('basalt.job.runs')
      const duration = meter.createHistogram('basalt.job.duration', {
        unit: 'ms',
        advice: { explicitBucketBoundaries: DURATION_BOUNDARIES },
      })
      // A sink that fails itself ends neither the loop nor the run's own error.
      const tell = (cause: Cause.Cause<unknown>) =>
        Effect.ignoreCause(Effect.suspend(() => report(cause)))
      const once = Effect.gen(function* () {
        const started = yield* Clock.currentTimeNanos
        const scoped = Effect.scoped(run)
        const exit = yield* Effect.exit(interruptible ? Effect.interruptible(scoped) : scoped)
        // The scope is closed before it interrupts the loop, so an interrupt of the run's own stays an error.
        const drained =
          interruptible &&
          Predicate.isTagged(scope.state, 'Closed') &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause)
        if (drained) return
        duration.record(Number((yield* Clock.currentTimeNanos) - started) / 1e6, { job: name })
        runs.add(1, { job: name, outcome: Exit.isSuccess(exit) ? 'ok' : 'error' })
        if (Exit.isSuccess(exit)) return
        yield* tell(exit.cause)
        // Fails the span; the loop's own `ignoreCause` drops it.
        return yield* Effect.failCause(exit.cause)
      }).pipe(
        Effect.withSpan(`job.${name}`, { root: true }),
        Effect.ignoreCause,
        Effect.uninterruptible,
      )
      const loop = immediate ? Effect.repeat(once, schedule) : Effect.schedule(once, schedule)
      // A schedule that fails ends the loop for good, so the sink hears of it too. A closing scope is no failure.
      return Effect.forkScoped(
        Effect.tapCause(loop, (cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : tell(cause),
        ),
      )
    }),
  )
