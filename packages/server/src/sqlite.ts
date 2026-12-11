/**
 * One way to open a SQLite database on `bun:sqlite`. SQLite's own defaults (journal mode `delete`, no busy
 * timeout) fail with "database is locked" once a second process opens the file. Needs Bun.
 */
import { Database, SQLiteError } from 'bun:sqlite'

export type OpenSqliteOptions = {
  /** how long a statement waits for another connection's lock before it throws (default 10_000) */
  readonly busyTimeoutMs?: number
  /**
   * `false` leaves foreign keys unenforced (default `true`): a migration that rebuilds a table drops the old one,
   * which cascades into the rows that reference it, and the pragma cannot change inside the migrator's transaction.
   */
  readonly foreignKeys?: boolean
  /**
   * `true` opens an existing file read-only (default `false`): it is never created, its journal mode is left as it is,
   * and foreign keys stay unset. The busy timeout still applies.
   */
  readonly readonly?: boolean
}

/**
 * Only a file not yet in WAL needs this. SQLite does not apply the busy timeout to the switch while another
 * connection holds a write transaction: it throws at once, so the wait is here.
 */
function switchToWal(database: Database, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      database.run('PRAGMA journal_mode = WAL')
      return
    } catch (error) {
      const busy = error instanceof SQLiteError && error.code === 'SQLITE_BUSY'
      if (!busy || Date.now() >= deadline) throw error
      Bun.sleepSync(10)
    }
  }
}

/**
 * Opens `path`, creating the file, with WAL, a busy timeout and foreign keys; `:memory:` stays out of WAL. With
 * `readonly` it opens an existing file and changes nothing in it.
 */
export function openSqlite(path: string, options: OpenSqliteOptions = {}): Database {
  const { busyTimeoutMs = 10_000, foreignKeys = true, readonly = false } = options
  const database = new Database(path, readonly ? { readonly: true } : { create: true })
  try {
    // First: every statement after it, the switch to WAL included, waits for another process's lock.
    database.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    if (readonly) return database
    if (path !== ':memory:') switchToWal(database, busyTimeoutMs)
    if (foreignKeys) database.run('PRAGMA foreign_keys = ON')
  } catch (error) {
    database.close()
    throw error
  }
  return database
}
