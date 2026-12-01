/**
 * The Drizzle client on postgres-js and the boot migration. Source: free-planning-poker,
 * `apps/api/src/db/client.ts` (one injected client; migrations under a session advisory lock held on a
 * connection of its own).
 */
import { sql } from 'drizzle-orm'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import type { Transactions } from '../ports/transactions.ts'
import * as schema from './schema.ts'

export type Db = PostgresJsDatabase<typeof schema>

/** The client inside a transaction of its own. */
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0]

export type DbClient = { readonly db: Db; readonly close: () => Promise<void> }

const APPLICATION_NAME = 'basalt-reference'

/** The limits of a serving connection, in milliseconds. */
const SERVING_LIMITS = {
  statement_timeout: 30_000,
  lock_timeout: 10_000,
  idle_in_transaction_session_timeout: 60_000,
}

/** How long `close` lets running queries end before it cuts them, in seconds. */
const CLOSE_TIMEOUT_S = 5

function open(url: string, max: number, limits: Record<string, number>): DbClient {
  const client = postgres(url, {
    max,
    connection: { application_name: APPLICATION_NAME, ...limits },
    // The migrator's "already exists, skipping" notices are no news.
    onnotice: () => {},
  })
  return {
    db: drizzle(client, { schema }),
    close: () => client.end({ timeout: CLOSE_TIMEOUT_S }),
  }
}

/** The serving pool. Nothing connects before the first query. */
export function createDb(url: string, options: { readonly max?: number } = {}): DbClient {
  return open(url, options.max ?? 10, SERVING_LIMITS)
}

export function dbTransactions(db: Db): Transactions<DbTx> {
  return { run: (work) => db.transaction(work) }
}

/** The two-integer key of the migration lock: this application, then the job. */
const LOCK_NAMESPACE = 1_651_536_244
const LOCK_MIGRATE = 1

/**
 * Applies every migration that has not run yet, so two processes that start together run them one after
 * the other. Closing the lock's connection releases the lock, also when this process dies. Neither
 * connection carries the serving limits: waiting for the lock or building an index may take longer.
 */
export async function migrateOnStart(url: string, migrationsFolder: string): Promise<void> {
  const lock = open(url, 1, {})
  const work = open(url, 1, {})
  try {
    await lock.db.execute(sql`SELECT pg_advisory_lock(${LOCK_NAMESPACE}, ${LOCK_MIGRATE})`)
    await migrate(work.db, {
      migrationsFolder,
      migrationsSchema: 'reference',
      migrationsTable: '__drizzle_migrations',
    })
  } finally {
    await work.close()
    await lock.close()
  }
}
