/**
 * The server's services as one layer, in the order they are acquired: the database pool, then what stands on it. A
 * runtime built from it releases them in reverse. Effect spans and log lines go to the OpenTelemetry provider the
 * process started.
 */
import { loggingLayer, tracingLayer } from 'basalt-server/effect/tracing'
import { databaseLayer } from 'basalt-server/effect/db'
import * as Layer from 'effect/Layer'
import { Upstream } from './upstream.ts'

/** What the routes' programs run on. */
export type AppServices = Upstream

export type ServicesConfig = {
  readonly databaseUrl: string
  /** sessions of the server's own pool */
  readonly databasePoolMax: number
  readonly upstreamUrl: string
}

/**
 * `Db` and `Transactions` are in the runtime for the services that read and write: the pool connects with the first
 * query. A table, a migration folder and `migrateOnStart` (a boot step before the runtime) come with the first one.
 */
export const servicesLayer = (config: ServicesConfig) =>
  Upstream.live(config.upstreamUrl).pipe(
    Layer.provideMerge(
      databaseLayer({
        url: config.databaseUrl,
        max: config.databasePoolMax,
        applicationName: '{{name}}',
      }),
    ),
    Layer.provideMerge(tracingLayer),
    Layer.provideMerge(loggingLayer),
  )
