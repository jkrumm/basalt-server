/**
 * The scheduled job: notes older than the retention are deleted once a night. croner is for schedules
 * that may miss a run during a restart; work that must survive one goes through the `Jobs` port.
 */
import { Cron } from 'croner'
import type { Clock } from '../ports/clock.ts'
import type { NoteStore } from '../ports/notes.ts'

export const RETENTION_SCHEDULE = { cron: '0 3 * * *', timeZone: 'Europe/Berlin' } as const

const DAY_MS = 24 * 60 * 60 * 1000

export type RetentionPorts = {
  readonly notes: Pick<NoteStore<never>, 'deleteCreatedBefore'>
  readonly clock: Clock
  readonly retentionDays: number
  log(line: string): void
  report(error: unknown): void
}

export type RetentionJob = {
  /** begins to follow the schedule and says when it runs next; nothing runs on its own before */
  start(): void
  /** one run now, schedule or not; while a run is under way it joins that one */
  trigger(): Promise<void>
  /** the first scheduled run after `after` */
  nextRun(after: Date): Date | null
  /** whether the schedule is being followed */
  scheduled(): boolean
  /** ends the schedule and waits for the run under way */
  stop(): Promise<void>
}

export function retentionJob(ports: RetentionPorts): RetentionJob {
  let running: Promise<void> | undefined

  const sweep = async () => {
    const cutoff = new Date(ports.clock.now().getTime() - ports.retentionDays * DAY_MS)
    const deleted = await ports.notes.deleteCreatedBefore(cutoff)
    ports.log(`retention: deleted ${deleted} notes older than ${ports.retentionDays} days`)
  }

  // croner's `protect` covers only the runs its own timer starts, not `trigger()`: this covers both.
  const once = () => {
    running ??= sweep()
      .catch((error: unknown) => ports.report(error))
      .finally(() => {
        running = undefined
      })
    return running
  }

  const cron = new Cron(
    RETENTION_SCHEDULE.cron,
    { timezone: RETENTION_SCHEDULE.timeZone, protect: true, paused: true },
    once,
  )

  return {
    start: () => {
      cron.resume()
      const next = cron.nextRun(ports.clock.now())
      ports.log(`retention: scheduled, next run ${next?.toISOString() ?? 'never'}`)
    },
    trigger: () => cron.trigger(),
    nextRun: (after) => cron.nextRun(after),
    scheduled: () => cron.isRunning(),
    async stop() {
      cron.stop()
      await running
    },
  }
}
