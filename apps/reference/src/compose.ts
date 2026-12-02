/**
 * The composition root: builds the adapters from the parsed environment and says what to release at
 * shutdown. Source: free-planning-poker, `apps/api/src/app/compose.ts`.
 */
import { createFeed } from 'basalt-server/elysia'
import { metrics } from 'basalt-server/telemetry'
import { httpGateway } from './adapters/http-gateway.ts'
import { startPgBossJobs } from './adapters/pgboss-jobs.ts'
import type { Health } from 'basalt-server/lifecycle'
import { postgresNotes } from './adapters/postgres-notes.ts'
import { postgresOutbox } from './adapters/postgres-outbox.ts'
import type { AppDeps } from './app.ts'
import { startDelivery, type AttemptOutcome } from './app/delivery.ts'
import { createDb, dbTransactions, type DbTx } from './db/client.ts'
import type { Env } from './env.ts'
import { retentionJob } from './jobs/retention.ts'
import { systemClock, systemIds } from './ports/clock.ts'
import type { Gateway } from './ports/gateway.ts'
import type { Note } from './ports/notes.ts'

export type Step = { readonly name: string; run(): Promise<unknown> }

export type Composed = {
  readonly deps: AppDeps<DbTx>
  /** Starts what runs on a schedule; called once the listener is up. */
  readonly start: () => void
  /** To run before the listener stops: it waits for these requests, which would not end on their own. */
  readonly beforeStop: readonly Step[]
  /** In the order to release them, after the listener has stopped. */
  readonly release: readonly Step[]
}

export type ComposeOptions = {
  /** the lifecycle's; `/health` reads it */
  readonly health: Health
  readonly report: (error: unknown) => void
  readonly log: (line: string) => void
  /** replaces the gateway the environment describes; for tests */
  readonly gateway?: Gateway
}

/** The schema must be migrated: the job queue installs its tables into it. */
export async function compose(env: Env, options: ComposeOptions): Promise<Composed> {
  const database = createDb(env.databaseUrl, { max: env.databasePoolMax })
  const jobs = await startPgBossJobs({
    url: env.databaseUrl,
    schema: 'reference',
    poolMax: env.jobsPoolMax,
    report: options.report,
  })
  const feed = createFeed<Note>()
  const notes = {
    notes: postgresNotes(database.db),
    outbox: postgresOutbox(database.db),
    transactions: dbTransactions(database.db),
    jobs,
    clock: systemClock,
    ids: systemIds,
    feed,
  }
  const retention =
    env.noteRetentionDays === undefined
      ? undefined
      : retentionJob({
          notes: notes.notes,
          clock: notes.clock,
          retentionDays: env.noteRetentionDays,
          log: options.log,
          report: options.report,
        })
  const gateway = options.gateway ?? (env.gateway && httpGateway(env.gateway))
  if (gateway) {
    // Made here, after telemetry has started: an instrument made earlier stays silent.
    const attempts = metrics.getMeter('basalt-reference').createCounter('outbox.attempts')
    const count = (outcome: AttemptOutcome) => attempts.add(1, { outcome })
    await startDelivery({ ...notes, gateway, log: options.log, count })
  } else options.log('delivery is off: EMAIL_GATEWAY_URL is unset, outbox rows stay pending')
  return {
    deps: { health: options.health, tokens: env.tokens, notes, report: options.report },
    start() {
      if (retention) retention.start()
      else options.log('retention is off: NOTE_RETENTION_DAYS is unset, notes are kept')
    },
    beforeStop: [{ name: 'event streams', run: async () => feed.close() }],
    // The workers first: their running jobs still need the database.
    release: [
      { name: 'retention', run: async () => retention?.stop() },
      { name: 'jobs', run: () => jobs.stop() },
      { name: 'database', run: database.close },
    ],
  }
}
