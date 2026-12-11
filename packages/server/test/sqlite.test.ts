import { afterAll, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite } from '../src/sqlite.ts'

const dir = mkdtempSync(join(tmpdir(), 'basalt-server-sqlite-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function pragmas(database: Database) {
  const read = (name: string) => Object.values(database.query(`PRAGMA ${name}`).get() ?? {})[0]
  return {
    journalMode: read('journal_mode'),
    busyTimeout: read('busy_timeout'),
    foreignKeys: read('foreign_keys'),
  }
}

/** A file with one table, still in SQLite's default journal mode. */
function plainFile(name: string): string {
  const path = join(dir, name)
  const database = new Database(path, { create: true })
  database.run('CREATE TABLE notes (title TEXT NOT NULL)')
  database.close()
  return path
}

/**
 * Another process that holds a write transaction on `path` and commits it after `ms`. It has to be one: a statement
 * that waits for a lock blocks this thread, so a holder in it could never commit. Its COMMIT gets a busy timeout too: the
 * WAL switch in the test takes locks for a moment on each retry, and a COMMIT without a timeout fails at once on one.
 */
async function writer(path: string, ms: number) {
  const script = `
    const { Database } = require('bun:sqlite')
    const database = new Database(process.env.HELD_DATABASE)
    database.run('PRAGMA busy_timeout = 2000')
    database.run('BEGIN IMMEDIATE')
    database.run("INSERT INTO notes VALUES ('held')")
    console.log('held')
    await Bun.sleep(${ms})
    database.run('COMMIT')
  `
  const child = Bun.spawn([process.execPath, '-e', script], {
    env: { HELD_DATABASE: path },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  await child.stdout.getReader().read()
  return child
}

const titles = (database: Database) =>
  database.query<{ title: string }, []>('SELECT title FROM notes ORDER BY rowid').all()

test('a file is opened in WAL, with a 10 s busy timeout and foreign keys', () => {
  const database = openSqlite(join(dir, 'new.db'))
  expect(pragmas(database)).toEqual({ journalMode: 'wal', busyTimeout: 10_000, foreignKeys: 1 })
  database.close()
})

test('a database in memory keeps its journal mode', () => {
  const database = openSqlite(':memory:')
  expect(pragmas(database).journalMode).toBe('memory')
  database.close()
})

test('foreign keys stay off on request', () => {
  const database = openSqlite(':memory:', { foreignKeys: false })
  expect(pragmas(database).foreignKeys).toBe(0)
  database.close()
})

test('a second connection waits for the write transaction of the first', async () => {
  const path = plainFile('shared.db')
  const database = openSqlite(path, { busyTimeoutMs: 2000 })
  const impatient = openSqlite(path, { busyTimeoutMs: 0 })
  const held = await writer(path, 200)
  expect(() => impatient.run("INSERT INTO notes VALUES ('no')")).toThrow('database is locked')
  database.run("INSERT INTO notes VALUES ('second')")
  expect(titles(database)).toEqual([{ title: 'held' }, { title: 'second' }])
  expect(await held.exited).toBe(0)
  impatient.close()
  database.close()
})

test('the switch to WAL waits for a writer too', async () => {
  const path = plainFile('switch.db')
  const held = await writer(path, 200)
  const database = openSqlite(path, { busyTimeoutMs: 2000 })
  expect(pragmas(database).journalMode).toBe('wal')
  expect(titles(database)).toEqual([{ title: 'held' }])
  expect(await held.exited).toBe(0)
  database.close()
})

test('a lock held past the busy timeout still throws', () => {
  const path = plainFile('stuck.db')
  const holder = new Database(path)
  holder.run('BEGIN IMMEDIATE')
  expect(() => openSqlite(path, { busyTimeoutMs: 30 })).toThrow('database is locked')
  holder.close()
})

test('a read-only open reads an existing WAL file, keeps the busy timeout and refuses a write', () => {
  const path = join(dir, 'readonly.db')
  const writable = openSqlite(path)
  writable.run('CREATE TABLE notes (title TEXT NOT NULL)')
  writable.run("INSERT INTO notes VALUES ('kept')")
  writable.close()
  const database = openSqlite(path, { readonly: true })
  expect(pragmas(database)).toEqual({ journalMode: 'wal', busyTimeout: 10_000, foreignKeys: 0 })
  expect(titles(database)).toEqual([{ title: 'kept' }])
  expect(() => database.run("INSERT INTO notes VALUES ('no')")).toThrow('readonly')
  database.close()
})

test('a read-only open of a missing path throws and creates no file', () => {
  const path = join(dir, 'missing.db')
  expect(() => openSqlite(path, { readonly: true })).toThrow()
  expect(existsSync(path)).toBe(false)
})
