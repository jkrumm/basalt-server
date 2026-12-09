/**
 * Background jobs that live beside the data, on pg-boss with a pool of its own in the app's schema. A job enqueued
 * inside a transaction exists only if it commits: its insert runs on the ambient transaction's connection. A job
 * runs at least once, so a handler is idempotent. The settings are what spike S7 measured (docs/spikes/s7.md).
 * This is the only file that knows the library.
 */
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as SqlClient from 'effect/sql/SqlClient'
import { PgBoss } from 'pg-boss'
import { report } from './report.ts'

export type JobData = Readonly<Record<string, string | number | boolean>>

export class Jobs extends Context.Service<
  Jobs,
  {
    enqueue(
      queue: string,
      data: JobData,
      options?: { readonly startAfter?: Date },
    ): Effect.Effect<void>
    /**
     * Registers the worker of a queue. A handler that fails, or whose process dies, gets the job again. `data` is
     * what was stored, so the handler parses it. The handler runs on the services of the fiber that registers it.
     */
    work<E, R>(
      queue: string,
      handler: (data: unknown) => Effect.Effect<void, E, R>,
    ): Effect.Effect<void, never, R>
  }
>()('basalt-reference/services/jobs/Jobs') {}

export type JobsTiming = {
  /** how often an idle worker looks for a job */
  readonly pollSeconds: number
  /** how long a job may go without a sign of life before another worker takes it; 10 at least */
  readonly heartbeatSeconds: number
  readonly superviseSeconds: number
  /** the wait before a job whose handler failed, or whose worker died, runs again */
  readonly retryDelaySeconds: number
}

const TIMING: JobsTiming = {
  pollSeconds: 2,
  heartbeatSeconds: 10,
  superviseSeconds: 15,
  retryDelaySeconds: 60,
}

/** Reruns after a crash or a failure. High, so that an outage of the database does not use them up. */
const RETRY_LIMIT = 1000
/** How long a job waits for a worker before it is deleted. A year: a worker may be switched off. */
const RETENTION_SECONDS = 365 * 24 * 60 * 60
/** How long `stop` waits for running handlers: inside the process's drain deadline. */
const STOP_TIMEOUT_MS = 10_000

export type PgBossConfig = {
  readonly url: string
  /** the app's schema, which must exist */
  readonly schema: string
  readonly poolMax: number
  readonly timing?: Partial<JobsTiming>
}

/**
 * Installs or migrates the job tables when built; stops the workers, waiting for running handlers, when released.
 * A failure of the library is a defect that keeps its own message: the caller answers 500, the boot step names it.
 */
export const pgBossJobs = (config: PgBossConfig) =>
  Layer.effect(
    Jobs,
    Effect.gen(function* () {
      const timing = { ...TIMING, ...config.timing }
      const sql = yield* SqlClient.SqlClient
      const services = yield* Effect.context()
      const boss = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const created = new PgBoss({
            connectionString: config.url,
            max: config.poolMax,
            application_name: 'basalt-reference-jobs',
            schema: config.schema,
            createSchema: false,
            superviseIntervalSeconds: timing.superviseSeconds,
            monitorIntervalSeconds: timing.superviseSeconds,
          })
          // Without a listener an error event ends the process.
          created.on('error', (error) => Effect.runForkWith(services)(report(Cause.die(error))))
          return created.start()
        }),
        (started) =>
          Effect.promise(() => started.stop({ graceful: true, timeout: STOP_TIMEOUT_MS })),
      )

      const queues = new Map<string, Promise<void>>()
      /** Creates a queue once per process; creating one that exists changes nothing. */
      const ensure = (queue: string) =>
        Effect.promise(() => {
          let created = queues.get(queue)
          if (!created) {
            created = boss.createQueue(queue, {
              heartbeatSeconds: timing.heartbeatSeconds,
              retryLimit: RETRY_LIMIT,
              retryDelay: timing.retryDelaySeconds,
              retentionSeconds: RETENTION_SECONDS,
            })
            queues.set(queue, created)
            created.catch(() => queues.delete(queue))
          }
          return created
        })

      return Jobs.of({
        enqueue: (queue, data, options) =>
          Effect.gen(function* () {
            yield* ensure(queue)
            // The caller's services carry its transaction: pg-boss's insert runs on that connection.
            const run = Effect.runPromiseWith(yield* Effect.context())
            yield* Effect.promise(() =>
              boss.send(queue, data, {
                db: {
                  executeSql: (text: string, values: unknown[]) =>
                    run(Effect.map(sql.unsafe(text, values), (rows) => ({ rows: [...rows] }))),
                },
                ...(options?.startAfter ? { startAfter: options.startAfter } : {}),
              }),
            )
          }),
        work: <E, R>(queue: string, handler: (data: unknown) => Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            yield* ensure(queue)
            const run = Effect.runPromiseWith(yield* Effect.context<R>())
            yield* Effect.promise(() =>
              boss.work(queue, { pollingIntervalSeconds: timing.pollSeconds }, ([job]) =>
                job ? run(handler(job.data).pipe(Effect.tapCause(report))) : Promise.resolve(),
              ),
            )
          }),
      })
    }),
  )
