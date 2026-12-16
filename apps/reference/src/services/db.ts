/** The app's database settings on the package's pool, transactions and migration lock. */
import {
  databaseLayer as packageDatabaseLayer,
  migrateOnStart as packageMigrate,
} from 'basalt-server/effect/db'

const APPLICATION_NAME = 'basalt-reference'

/**
 * The limits of a serving connection, in milliseconds, sent in every connection's startup packet. The pool adds
 * `idle_in_transaction_session_timeout` itself.
 */
const SERVING_LIMITS = {
  statement_timeout: '30000',
  lock_timeout: '10000',
}

export type PoolOptions = { readonly url: string; readonly max: number }

/** The pool with the Drizzle database and the transactions on it; the SQL client stays visible to the job queue. */
export const databaseLayer = (options: PoolOptions) =>
  packageDatabaseLayer({
    ...options,
    applicationName: APPLICATION_NAME,
    startupParameters: SERVING_LIMITS,
  })

/** The first integer of the migration lock: this application. */
const LOCK_NAMESPACE = 1_651_536_244

export const migrateOnStart = (url: string, migrationsFolder: string) =>
  packageMigrate({
    url,
    migrationsFolder,
    migrationsSchema: 'reference',
    applicationName: APPLICATION_NAME,
    lockNamespace: LOCK_NAMESPACE,
  })
