import { desc, eq, lt } from 'drizzle-orm'
import type { Db, DbTx } from '../db/client.ts'
import { notes } from '../db/schema.ts'
import type { NoteStore } from '../ports/notes.ts'

export function postgresNotes(db: Db): NoteStore<DbTx> {
  return {
    async insert(tx, note) {
      await tx.insert(notes).values(note)
    },
    async find(id) {
      const [row] = await db.select().from(notes).where(eq(notes.id, id))
      return row
    },
    async list(limit) {
      return db.select().from(notes).orderBy(desc(notes.createdAt), desc(notes.id)).limit(limit)
    },
    async deleteCreatedBefore(cutoff) {
      const deleted = await db
        .delete(notes)
        .where(lt(notes.createdAt, cutoff))
        .returning({ id: notes.id })
      return deleted.length
    },
  }
}
