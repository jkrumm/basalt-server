/**
 * A SQLite database for one test: in memory, opened as the server opens its own, with the server's drizzle
 * migrations applied. Needs Bun and `drizzle-orm`. A subpath of its own, so `basalt-server/test` loads neither.
 */
import type { Database } from 'bun:sqlite'
import type { AnyRelations, EmptyRelations } from 'drizzle-orm'
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { openSqlite } from '../sqlite.ts'

export type TestSqliteOptions<TRelations extends AnyRelations = EmptyRelations> = {
  /** the folder drizzle-kit writes: one directory per migration, each with its `migration.sql` */
  readonly migrationsFolder: string
  /** what `defineRelations` returned, for `db.query` */
  readonly relations?: TRelations
}

export type TestSqlite<TRelations extends AnyRelations = EmptyRelations> = {
  readonly client: Database
  readonly db: SQLiteBunDatabase<TRelations>
  /** closes the database, and its rows are gone */
  readonly close: () => void
}

export function startTestSqlite<TRelations extends AnyRelations = EmptyRelations>({
  migrationsFolder,
  relations,
}: TestSqliteOptions<TRelations>): TestSqlite<TRelations> {
  const client = openSqlite(':memory:')
  const db = drizzle({ client, relations })
  migrate(db, { migrationsFolder })
  return { client, db, close: () => client.close() }
}
