/**
 * The app's services as one layer, in the order they are acquired: the pool, the stores and the job queue on it,
 * then the workers. A runtime built from it releases them in reverse: the retention schedule, the job workers
 * (waiting for running handlers), then the pool. Effect spans go to the OpenTelemetry provider the process started.
 */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import * as Layer from 'effect/Layer'
import { databaseLayer, type Transactions } from './db.ts'
import { deliveryLayer } from './delivery.ts'
import type { GatewayConfig } from './gateway.ts'
import { Ids } from './ids.ts'
import { pgBossJobs, type Jobs } from './jobs.ts'
import { NoteStore, type NoteEvents } from './notes.ts'
import { OutboxStore } from './outbox.ts'
import { retentionLayer } from './retention.ts'

/** What the routes' programs run on: the services, and the event streams the process wires in. */
export type AppServices = NoteStore | OutboxStore | Transactions | Jobs | Ids | NoteEvents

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
}

/** The schema must be migrated: the job queue installs its tables into it. */
export const servicesLayer = (config: ServicesConfig) => {
  const base = Layer.mergeAll(
    NoteStore.layer,
    OutboxStore.layer,
    pgBossJobs({ url: config.databaseUrl, schema: 'reference', poolMax: config.jobsPoolMax }),
    Ids.layer,
  ).pipe(
    Layer.provideMerge(databaseLayer({ url: config.databaseUrl, max: config.databasePoolMax })),
  )
  const workers = Layer.mergeAll(
    deliveryLayer(config.gateway),
    retentionLayer(config.noteRetentionDays),
  )
  return workers.pipe(Layer.provideMerge(base), Layer.provideMerge(OtelTracer.layerGlobal))
}
