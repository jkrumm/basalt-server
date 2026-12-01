/**
 * Spike S7, throwaway: pg-boss behind a small enqueue/work surface. Two drivers for pg-boss's own
 * connections: its bundled `pg` pool (a URL) or Bun's SQL client through `fromBunSql`.
 */
import { SQL } from 'bun'
import { sql } from 'drizzle-orm'
import { fromBunSql, fromDrizzle, PgBoss, type ConstructorOptions } from 'pg-boss'
import type { Db } from '../db/client.ts'

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export type JobsConfig = {
  readonly url: string
  readonly driver: 'bun-sql' | 'pg'
  /** pg-boss's schema; the app's own schema when one role owns one schema */
  readonly schema: string
  /** pool size of pg-boss's own connections */
  readonly max: number
  readonly applicationName: string
  readonly options?: Partial<ConstructorOptions>
}

export type Jobs = {
  readonly boss: PgBoss
  start(): Promise<void>
  stop(): Promise<void>
}

export function createJobs(config: JobsConfig): Jobs {
  const common = { schema: config.schema, ...config.options }
  const bun =
    config.driver === 'bun-sql'
      ? new SQL({
          url: config.url,
          max: config.max,
          connection: { application_name: config.applicationName },
        })
      : undefined
  const boss = new PgBoss(
    bun
      ? { ...common, db: fromBunSql(bun) }
      : {
          ...common,
          connectionString: config.url,
          max: config.max,
          application_name: config.applicationName,
        },
  )
  return {
    boss,
    start: async () => void (await boss.start()),
    stop: async () => {
      await boss.stop({ graceful: true, timeout: 5_000 })
      await bun?.close()
    },
  }
}

/** The port's enqueue: the job commits or rolls back with the caller's Drizzle transaction. */
export function enqueueIn<T extends object>(
  boss: PgBoss,
  tx: Tx,
  queue: string,
  data: T,
): Promise<string | null> {
  return boss.send(queue, data, { db: fromDrizzle(tx, sql) })
}
