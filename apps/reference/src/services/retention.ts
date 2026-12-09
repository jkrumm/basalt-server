/**
 * Notes older than the retention are deleted once a night. The schedule is an Effect fiber: it may miss a run while
 * the process is down, so work that must survive a restart goes through the job queue instead. A run under way
 * finishes before the runtime is released; the wait between runs does not hold it.
 */
import * as Cron from 'effect/Cron'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { retentionCutoff } from '../core/notes.ts'
import { NoteStore } from './notes.ts'
import { report } from './report.ts'

export const RETENTION_CRON = Cron.parseUnsafe('0 3 * * *', 'Europe/Berlin')

/** One run: deletes what is older than `days` and says how many. */
export const sweep = Effect.fn('retention.sweep')(function* (days: number) {
  const store = yield* NoteStore
  const deleted = yield* store.deleteCreatedBefore(retentionCutoff(yield* DateTime.nowAsDate, days))
  yield* Effect.log(`retention: deleted ${deleted} notes older than ${days} days`)
})

/** Follows the schedule while the runtime lives; without a retention every note is kept. */
export const retentionLayer = (days: number | undefined) =>
  days === undefined
    ? Layer.effectDiscard(
        Effect.log('retention is off: NOTE_RETENTION_DAYS is unset, notes are kept'),
      )
    : Layer.effectDiscard(
        Effect.gen(function* () {
          const next = Cron.next(RETENTION_CRON, yield* DateTime.now)
          yield* Effect.log(`retention: scheduled, next run ${next.toISOString()}`)
          const run = Effect.uninterruptible(sweep(days).pipe(Effect.catchCause(report)))
          yield* Effect.forkScoped(Effect.schedule(run, Schedule.cron(RETENTION_CRON)))
        }),
      )
