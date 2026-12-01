import { index, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'

/** The app's one schema; the migration journal and the job tables live in it too. */
export const reference = pgSchema('reference')

export const notes = reference.table(
  'notes',
  {
    id: uuid().primaryKey(),
    body: text().notNull(),
    // Milliseconds, as a `Date` holds them, so a row reads back as it was written.
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull(),
  },
  (table) => [index('notes_created_at_idx').on(table.createdAt)],
)

/** Messages on their way out. The id is the Idempotency-Key of every delivery attempt. */
export const outbox = reference.table('outbox', {
  id: uuid().primaryKey(),
  path: text().notNull(),
  body: jsonb().$type<Record<string, unknown>>().notNull(),
  status: text({ enum: ['pending', 'delivered', 'failed'] }).notNull(),
  attempts: integer().notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, precision: 3 }).notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true, precision: 3 }),
})
