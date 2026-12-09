/**
 * The tables, and the Effect Schemas derived from them. The migrations in `drizzle/` are generated from this file
 * (`bunx drizzle-kit generate`).
 */
import { createInsertSchema } from 'drizzle-orm/effect-schema'
import { index, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import * as Schema from 'effect/Schema'
import { NOTE_BODY_MAX } from '../core/notes.ts'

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

const noteInsert = createInsertSchema(notes, {
  // Postgres text holds no NUL: refused at the edge, not as a failed insert. The length counts UTF-16 units. JSON
  // Schema takes a pattern only from a RegExp with the Unicode flag.
  body: (body) =>
    body.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(NOTE_BODY_MAX),
      Schema.isPattern(/^[^\0]*$/u),
    ),
})

/** What `POST /notes` takes: the body column of an insert, with the limits above. */
export const NewNote = Schema.Struct({ body: noteInsert.fields.body })
