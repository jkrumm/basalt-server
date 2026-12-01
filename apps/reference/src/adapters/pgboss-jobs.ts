/**
 * The Jobs port on pg-boss, on its bundled `pg` driver with a pool of its own, in the app's schema. The
 * settings are what spike S7 measured (docs/spikes/s7.md): a small pool, a queue heartbeat and both
 * supervision intervals lowered, so a killed worker's job runs again within about a quarter of a minute plus
 * the retry delay. This is the only file that knows the library.
 */
import { sql } from 'drizzle-orm'
import { fromDrizzle, PgBoss } from 'pg-boss'
import type { DbTx } from '../db/client.ts'
import type { Jobs } from '../ports/jobs.ts'

export type JobsTiming = {
  /** how often an idle worker looks for a job */
  readonly pollSeconds: number
  /** how long a job may go without a sign of life before another worker takes it; 10 at least */
  readonly heartbeatSeconds: number
  readonly superviseSeconds: number
  /** the wait before a job whose handler threw, or whose worker died, runs again */
  readonly retryDelaySeconds: number
  readonly cronSeconds: number
}

const TIMING: JobsTiming = {
  pollSeconds: 2,
  heartbeatSeconds: 10,
  superviseSeconds: 15,
  retryDelaySeconds: 60,
  cronSeconds: 30,
}

/** Reruns after a crash or a throw. High, so that an outage of the database does not use them up. */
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
  readonly report: (error: unknown) => void
  readonly timing?: Partial<JobsTiming>
}

/** Installs or migrates the job tables, then answers the port. */
export async function startPgBossJobs(config: PgBossConfig): Promise<Jobs<DbTx>> {
  const timing = { ...TIMING, ...config.timing }
  const boss = new PgBoss({
    connectionString: config.url,
    max: config.poolMax,
    application_name: 'basalt-reference-jobs',
    schema: config.schema,
    createSchema: false,
    superviseIntervalSeconds: timing.superviseSeconds,
    monitorIntervalSeconds: timing.superviseSeconds,
    cronMonitorIntervalSeconds: timing.cronSeconds,
    cronWorkerIntervalSeconds: Math.min(timing.cronSeconds, 5),
  })
  // Without a listener an error event ends the process.
  boss.on('error', config.report)
  await boss.start()

  const queues = new Map<string, Promise<void>>()
  /** Creates a queue once per process; creating one that exists changes nothing. */
  function ensure(queue: string): Promise<void> {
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
  }

  return {
    async enqueue(tx, queue, data, options) {
      await ensure(queue)
      await boss.send(queue, data, {
        db: fromDrizzle(tx, sql),
        ...(options?.startAfter ? { startAfter: options.startAfter } : {}),
      })
    },
    async work(queue, handler) {
      await ensure(queue)
      await boss.work(queue, { pollingIntervalSeconds: timing.pollSeconds }, async ([job]) => {
        if (!job) return
        try {
          await handler(job.data)
        } catch (error) {
          config.report(error)
          throw error
        }
      })
    },
    async schedule(queue, cron) {
      await ensure(queue)
      const seconds = cron.trim().split(/\s+/).length === 6
      await boss.schedule(queue, cron, {}, { precision: seconds ? 'second' : 'minute' })
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: STOP_TIMEOUT_MS })
    },
  }
}
