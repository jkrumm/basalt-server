import { expect, test } from 'bun:test'
import { defineRelations } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { join } from 'node:path'
import { startTestSqlite } from '../../src/test-kit/sqlite.ts'

const migrationsFolder = join(import.meta.dir, 'sqlite-migrations')

const notes = sqliteTable('notes', { id: integer().primaryKey(), title: text().notNull() })
const tags = sqliteTable('tags', { name: text().notNull(), noteId: integer('note_id').notNull() })

test('both migrations are applied, and foreign keys are enforced', () => {
  const { db, close } = startTestSqlite({ migrationsFolder })
  db.insert(notes).values({ id: 1, title: 'first' }).run()
  db.insert(tags).values({ name: 'kept', noteId: 1 }).run()
  expect(db.select().from(tags).all()).toEqual([{ name: 'kept', noteId: 1 }])
  expect(() => db.insert(tags).values({ name: 'orphan', noteId: 2 }).run()).toThrow()
  close()
})

test('each call gets a fresh database', () => {
  const first = startTestSqlite({ migrationsFolder })
  first.db.insert(notes).values({ id: 1, title: 'first' }).run()
  const second = startTestSqlite({ migrationsFolder })
  expect(second.db.select().from(notes).all()).toEqual([])
  first.close()
  second.close()
  expect(() => first.client.query('SELECT 1').get()).toThrow()
})

test('relations reach db.query', () => {
  const relations = defineRelations({ notes })
  const { db, close } = startTestSqlite({ migrationsFolder, relations })
  db.insert(notes).values({ id: 1, title: 'first' }).run()
  expect(db.query.notes.findMany().sync()).toEqual([{ id: 1, title: 'first' }])
  close()
})
