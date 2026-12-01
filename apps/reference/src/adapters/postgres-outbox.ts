import { and, eq, sql } from 'drizzle-orm'
import type { Db, DbTx } from '../db/client.ts'
import { outbox } from '../db/schema.ts'
import type { OutboxStore } from '../ports/outbox.ts'

export function postgresOutbox(db: Db): OutboxStore<DbTx> {
  return {
    async insert(tx, row) {
      await tx.insert(outbox).values(row)
    },
    async find(id) {
      const [row] = await db.select().from(outbox).where(eq(outbox.id, id))
      return row
    },
    async markDelivered(id, at) {
      const updated = await db
        .update(outbox)
        .set({ status: 'delivered', attempts: sql`${outbox.attempts} + 1`, deliveredAt: at })
        .where(and(eq(outbox.id, id), eq(outbox.status, 'pending')))
        .returning({ id: outbox.id })
      return updated.length > 0
    },
    async recordFailure(tx, id, failure) {
      const updated = await tx
        .update(outbox)
        .set(failure)
        .where(
          and(
            eq(outbox.id, id),
            eq(outbox.status, 'pending'),
            eq(outbox.attempts, failure.attempts - 1),
          ),
        )
        .returning({ id: outbox.id })
      return updated.length > 0
    },
  }
}
