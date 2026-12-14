/**
 * The app's services as one layer, in the order they are acquired: the pool, the stores and the job queue on it,
 * then the workers. A runtime built from it releases them in reverse: the retention schedule, the job workers
 * (waiting for running handlers), then the pool. Effect spans and log records go to the OpenTelemetry providers the
 * process started.
 */
import type { Transactions } from 'basalt-server/effect'
import { loggingLayer, tracingLayer } from 'basalt-server/effect/tracing'
import { databaseLayer } from './db.ts'
import type * as Duration from 'effect/Duration'
import * as Layer from 'effect/Layer'
import { deliveryLayer } from './delivery.ts'
import type { GatewayConfig } from './gateway.ts'
import { Ids } from './ids.ts'
import { pgBossJobs, type Jobs, type JobsTiming } from './jobs.ts'
import { NoteStore, type NoteEvents } from './notes.ts'
import { OutboxStore } from './outbox.ts'
import { probeLayer, readinessOf, type HealthReasons } from './probe.ts'
import { retentionLayer } from './retention.ts'
import { httpSummaries, Summaries, summariesOff, type SummaryConfig } from './summary.ts'

/** What the routes' programs run on: the services, and the event streams the process wires in. */
export type AppServices =
  | NoteStore
  | OutboxStore
  | Transactions
  | Jobs
  | Ids
  | NoteEvents
  | Summaries

export type ServicesConfig = {
  readonly databaseUrl: string
  /** sessions of the app's own pool */
  readonly databasePoolMax: number
  /** sessions of the job queue's pool */
  readonly jobsPoolMax: number
  /** where the outbox is delivered; without it no delivery job runs */
  readonly gateway?: GatewayConfig | undefined
  /** notes older than this many days are deleted nightly; without it every note is kept */
  readonly noteRetentionDays?: number | undefined
  /** the summary service the routes ask; without it they answer 503 */
  readonly summary?: SummaryConfig | undefined
  /** where the health probe tells that the database is away; without it the probe's result goes nowhere */
  readonly health?: HealthReasons | undefined
  /** how often the health probe asks the database; default 5 seconds */
  readonly probeEvery?: Duration.Input | undefined
  /** the job queue's timing, for a test that cannot wait for the defaults */
  readonly jobsTiming?: Partial<JobsTiming> | undefined
}

/** The schema must be migrated: the job queue installs its tables into it. */
export const servicesLayer = (config: ServicesConfig) => {
  const base = Layer.mergeAll(
    NoteStore.layer,
    OutboxStore.layer,
    pgBossJobs({
      url: config.databaseUrl,
      schema: 'reference',
      poolMax: config.jobsPoolMax,
      ...(config.jobsTiming ? { timing: config.jobsTiming } : {}),
    }),
    Ids.layer,
    config.summary ? httpSummaries(config.summary) : summariesOff,
  ).pipe(
    Layer.provideMerge(databaseLayer({ url: config.databaseUrl, max: config.databasePoolMax })),
  )
  const workers = Layer.mergeAll(
    deliveryLayer(config.gateway),
    retentionLayer(config.noteRetentionDays),
    probeLayer({
      url: config.databaseUrl,
      ...(config.probeEvery === undefined ? {} : { every: config.probeEvery }),
    }).pipe(Layer.provide(readinessOf(config.health ?? { setReason: () => {} }))),
  )
  // The last two are built first, so what the workers and the pool log and trace goes out too.
  return workers.pipe(
    Layer.provideMerge(base),
    Layer.provideMerge(tracingLayer),
    Layer.provideMerge(loggingLayer),
  )
}
