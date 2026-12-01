import { desc, eq } from 'drizzle-orm'
import type { Db } from '../db/client.ts'
import { notes } from '../db/schema.ts'
import type { NoteStore } from '../ports/notes.ts'

export function postgresNotes(db: Db): NoteStore {
  return {
    async insert(note) {
      await db.insert(notes).values(note)
    },
    async find(id) {
      const [row] = await db.select().from(notes).where(eq(notes.id, id))
      return row
    },
    async list(limit) {
      return db.select().from(notes).orderBy(desc(notes.createdAt), desc(notes.id)).limit(limit)
    },
  }
}
