/**
 * The database: one pool on @effect/sql-pg, Drizzle's Effect driver on it, ambient transactions (`Transactions`), and
 * the boot migration under an advisory lock.
 */
import * as PgClient from '@effect/sql-pg/PgClient'
import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import { migrate } from 'drizzle-orm/effect-postgres/migrator'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as SqlClient from 'effect/sql/SqlClient'
import { isSqlError, LockTimeoutError, StatementTimeoutError } from 'effect/sql/SqlError'
import { Transactions } from './transactions.ts'

export { isDatabaseUnavailable } from './outage.ts'

const makeDatabase = PgDrizzle.makeWithDefaults()

export type Database = Effect.Success<typeof makeDatabase>

export class Db extends Context.Service<Db, Database>()('basalt-server/effect/Db') {
  static readonly layer = Layer.effect(Db, makeDatabase)
}

export type PoolOptions = {
  readonly url: string
  readonly max: number
  /** shown in `pg_stat_activity` */
  readonly applicationName: string
  /**
   * Settings sent in every connection's startup packet, such as `statement_timeout`, in milliseconds as text. A key
   * given here replaces the pool's default (`idle_in_transaction_session_timeout`, below).
   */
  readonly startupParameters?: Readonly<Record<string, string>>
}

/** Opening a connection, or waiting for a free one, fails after this instead of waiting forever. */
const CONNECT_TIMEOUT = '10 seconds'

/**
 * What every serving connection starts with. `Effect.timeout` around `Transactions.run` does not end BEGIN, COMMIT or
 * ROLLBACK (`EFFECT.md`, "Transactions and time limits"), so the server ends a session that holds a transaction open
 * and does nothing. `statement_timeout` has no default: a server with a long statement would fail on the bump.
 */
const SERVING_PARAMETERS = { idle_in_transaction_session_timeout: '60000' }

/** The serving pool. Nothing connects before the first query. */
export const poolLayer = (options: PoolOptions) =>
  PgClient.layer({
    url: Redacted.make(options.url),
    maxConnections: options.max,
    applicationName: options.applicationName,
    startupParameters: { ...SERVING_PARAMETERS, ...options.startupParameters },
    connectTimeout: CONNECT_TIMEOUT,
    acquireTimeout: CONNECT_TIMEOUT,
  })

/** The pool with the Drizzle database and the transactions on it; the SQL client stays visible to a job queue. */
export const databaseLayer = (options: PoolOptions) =>
  Layer.mergeAll(Db.layer, Transactions.layer).pipe(Layer.provideMerge(poolLayer(options)))

export type MigrateOptions = {
  readonly url: string
  readonly migrationsFolder: string
  readonly migrationsSchema: string
  readonly applicationName: string
  /** the first integer of the advisory lock: one number per application */
  readonly lockNamespace: number
  /** the second integer; default 1 */
  readonly lockKey?: number
  /** how long a migration statement waits for each lock; default 10_000, 0 means no limit */
  readonly lockTimeoutMs?: number
  /** how long one migration statement may take, lock waits included; default 600_000, 0 means no limit */
  readonly statementTimeoutMs?: number
}

/**
 * A query error names the statement and never why it failed, and a boot line prints no more than that. When the
 * database ended the statement at a limit, say so. The `cause` stays the one of the query error, so
 * `isDatabaseUnavailable` answers as before.
 */
const namingTheLimit = <E>(error: E, limits: string): E | Error => {
  if (!(error instanceof Error) || !Cause.isCause(error.cause)) return error
  for (const reason of error.cause.reasons) {
    if (!Cause.isFailReason(reason) || !isSqlError(reason.error)) continue
    const failure = reason.error.reason
    if (!(failure instanceof LockTimeoutError) && !(failure instanceof StatementTimeoutError))
      continue
    const said = failure.cause instanceof Error ? failure.cause.message : failure.message
    return new Error(`${error.message}: ${said} (${limits})`, { cause: error.cause })
  }
  return error
}

/**
 * Applies every migration that has not run yet, so two processes that start together run them one after the
 * other. The lock is held by the transaction the migrator runs in and ends with it, also when the process dies.
 * The wait for that lock has no limit, not even the role's own. Each migration statement then runs under
 * `lockTimeoutMs` and `statementTimeoutMs`: DDL that waits for a lock makes every later query on its table wait.
 */
export const migrateOnStart = (options: MigrateOptions) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const database = yield* makeDatabase
    const lockMs = options.lockTimeoutMs ?? 10_000
    const statementMs = options.statementTimeoutMs ?? 600_000
    // For this transaction only, as SET LOCAL does; unlike SET it takes parameters.
    const limit = (lock: number, statement: number) =>
      sql`SELECT set_config('lock_timeout', ${String(lock)}, true), set_config('statement_timeout', ${String(statement)}, true)`
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* limit(0, 0)
        yield* sql`SELECT pg_advisory_xact_lock(${options.lockNamespace}, ${options.lockKey ?? 1})`
        yield* limit(lockMs, statementMs)
        yield* migrate(database, {
          migrationsFolder: options.migrationsFolder,
          migrationsSchema: options.migrationsSchema,
          migrationsTable: '__drizzle_migrations',
        }).pipe(
          Effect.mapError((error) =>
            namingTheLimit(error, `lock_timeout ${lockMs} ms, statement_timeout ${statementMs} ms`),
          ),
        )
      }),
    )
  }).pipe(
    // An entry point of its own: the migration runs, on a pool of one, before the runtime is built.
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(options.url),
        maxConnections: 1,
        applicationName: options.applicationName,
        connectTimeout: CONNECT_TIMEOUT,
      }),
    ),
  )
