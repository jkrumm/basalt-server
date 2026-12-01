import { index, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'

/** The app's one schema; the migration journal lives in it too. */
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
