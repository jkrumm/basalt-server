/**
 * The database: one pool on @effect/sql-pg, Drizzle's Effect driver on it, ambient transactions, and the boot
 * migration under an advisory lock.
 */
import * as PgClient from '@effect/sql-pg/PgClient'
import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import { migrate } from 'drizzle-orm/effect-postgres/migrator'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as SqlClient from 'effect/sql/SqlClient'
import { isSqlError } from 'effect/sql/SqlError'

const APPLICATION_NAME = 'basalt-reference'

/** The limits of a serving connection, in milliseconds, sent in every connection's startup packet. */
const SERVING_LIMITS = {
  statement_timeout: '30000',
  lock_timeout: '10000',
  idle_in_transaction_session_timeout: '60000',
}

const makeDatabase = PgDrizzle.makeWithDefaults()

export type Database = Effect.Success<typeof makeDatabase>

export class Db extends Context.Service<Db, Database>()('basalt-reference/services/db/Db') {
  static readonly layer = Layer.effect(Db, makeDatabase)
}

/**
 * One unit of work: what `work` writes commits together, and nothing of it when it fails. The transaction is
 * ambient, so every statement the work runs on this pool takes part, the job queue's insert included.
 */
export class Transactions extends Context.Service<
  Transactions,
  { run<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> }
>()('basalt-reference/services/db/Transactions') {
  static readonly layer = Layer.effect(
    Transactions,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return Transactions.of({
        // A database error is a defect: the route answers 500 and reports it.
        run: (work) => sql.withTransaction(work).pipe(Effect.catchIf(isSqlError, Effect.die)),
      })
    }),
  )
}

export type PoolOptions = { readonly url: string; readonly max: number }

/** Opening a connection, or waiting for a free one, fails after this instead of waiting forever. */
const CONNECT_TIMEOUT = '10 seconds'

/** The serving pool. Nothing connects before the first query. */
export const poolLayer = (options: PoolOptions) =>
  PgClient.layer({
    url: Redacted.make(options.url),
    maxConnections: options.max,
    applicationName: APPLICATION_NAME,
    startupParameters: SERVING_LIMITS,
    connectTimeout: CONNECT_TIMEOUT,
    acquireTimeout: CONNECT_TIMEOUT,
  })

/** The pool with the Drizzle database and the transactions on it; the SQL client stays visible to the job queue. */
export const databaseLayer = (options: PoolOptions) =>
  Layer.mergeAll(Db.layer, Transactions.layer).pipe(Layer.provideMerge(poolLayer(options)))

/** The two-integer key of the migration lock: this application, then the job. */
const LOCK_NAMESPACE = 1_651_536_244
const LOCK_MIGRATE = 1

/**
 * Applies every migration that has not run yet, so two processes that start together run them one after the
 * other. The lock is held by the transaction the migrator runs in and ends with it, also when the process dies.
 * The connection carries no serving limits: waiting for the lock or building an index may take longer.
 */
export const migrateOnStart = (url: string, migrationsFolder: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const database = yield* makeDatabase
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}, ${LOCK_MIGRATE})`
        yield* migrate(database, {
          migrationsFolder,
          migrationsSchema: 'reference',
          migrationsTable: '__drizzle_migrations',
        })
      }),
    )
  }).pipe(
    // An entry point of its own: the migration runs, on a pool of one, before the runtime is built.
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(url),
        maxConnections: 1,
        applicationName: APPLICATION_NAME,
        connectTimeout: CONNECT_TIMEOUT,
      }),
    ),
  )
