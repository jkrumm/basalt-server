/**
 * Whether the database answers, told to `/health`: a query on a pool of its own (one session, short limits), so a
 * serving pool that is full or hung cannot hide an outage and a probe cannot take a session a request needs. The
 * report says `degraded` with a fixed reason while it fails, and `ok` again when it answers.
 */
import { poolLayer } from 'basalt-server/effect/db'
import * as Context from 'effect/Context'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as SqlClient from 'effect/sql/SqlClient'

/** Where a dependency's state is told: the process's health report. */
export class Readiness extends Context.Service<
  Readiness,
  { set(key: string, reason: string | null): Effect.Effect<void> }
>()('basalt-reference/services/probe/Readiness') {}

/** What of the process's health report the probe uses. */
export type HealthReasons = { setReason(key: string, reason: string | null): void }

export const readinessOf = (health: HealthReasons) =>
  Layer.succeed(
    Readiness,
    Readiness.of({ set: (key, reason) => Effect.sync(() => health.setReason(key, reason)) }),
  )

export const DATABASE_REASON = 'database unreachable'

export type ProbeOptions = {
  readonly url: string
  /** how often the database is asked; default 5 seconds */
  readonly every?: Duration.Input
}

/**
 * One check: a query that ends in 2 s, and the report it leaves. It runs with the tracer off: a span per tick would
 * be a root trace every 5 s, all of it noise.
 */
const check = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const readiness = yield* Readiness
  yield* sql`SELECT 1`.pipe(
    Effect.timeout('2 seconds'),
    Effect.matchEffect({
      onSuccess: () => readiness.set('database', null),
      onFailure: () => readiness.set('database', DATABASE_REASON),
    }),
  )
}).pipe(Effect.withTracerEnabled(false))

/** Asks at once and then every `every`, as a fiber of the runtime that ends before the probe's pool closes. */
export const probeLayer = (options: ProbeOptions) =>
  Layer.effectDiscard(
    Effect.forkScoped(Effect.repeat(check, Schedule.spaced(options.every ?? '5 seconds'))),
  ).pipe(
    Layer.provide(
      poolLayer({ url: options.url, max: 1, applicationName: 'basalt-reference-health' }),
    ),
  )
