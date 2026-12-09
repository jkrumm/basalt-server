/** The notes: their store and the use cases over it. A use case returns a value or fails with a tagged error. */
import { desc, eq, lt } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { NOTE_CREATED_MESSAGE, NOTE_LIST_LIMIT, type Note } from '../core/notes.ts'
import { Db } from 'basalt-server/effect/db'
import { Transactions } from 'basalt-server/effect'
import { Ids } from './ids.ts'
import { queueMessage } from './outbox.ts'
import { notes } from './schema.ts'

export class NoteNotFound extends Data.TaggedError('NoteNotFound')<{ readonly id: string }> {}

/** Where notes are kept. */
export class NoteStore extends Context.Service<
  NoteStore,
  {
    insert(note: Note): Effect.Effect<void>
    find(id: string): Effect.Effect<Note | undefined>
    /** Newest first, at most `limit`. */
    list(limit: number): Effect.Effect<readonly Note[]>
    /** Deletes every note created before `cutoff` and answers how many. */
    deleteCreatedBefore(cutoff: Date): Effect.Effect<number>
  }
>()('basalt-reference/services/notes/NoteStore') {
  static readonly layer = Layer.effect(
    NoteStore,
    Effect.gen(function* () {
      const db = yield* Db
      return NoteStore.of({
        insert: (note) => Effect.orDie(Effect.asVoid(db.insert(notes).values(note))),
        find: (id) =>
          Effect.orDie(Effect.map(db.select().from(notes).where(eq(notes.id, id)), ([row]) => row)),
        list: (limit) =>
          Effect.orDie(
            db.select().from(notes).orderBy(desc(notes.createdAt), desc(notes.id)).limit(limit),
          ),
        deleteCreatedBefore: (cutoff) =>
          Effect.orDie(
            Effect.map(
              db.delete(notes).where(lt(notes.createdAt, cutoff)).returning({ id: notes.id }),
              (deleted) => deleted.length,
            ),
          ),
      })
    }),
  )
}

/** Who hears of a new note once it is committed: the open event streams. */
export class NoteEvents extends Context.Service<
  NoteEvents,
  { publish(note: Note): Effect.Effect<void> }
>()('basalt-reference/services/notes/NoteEvents') {}

/** The note, its outbox message and the delivery job commit together or not at all; listeners hear of it after. */
export const createNote = Effect.fn('notes.create')(function* (input: { readonly body: string }) {
  const store = yield* NoteStore
  const transactions = yield* Transactions
  const ids = yield* Ids
  const events = yield* NoteEvents
  const note: Note = { id: yield* ids.next, body: input.body, createdAt: yield* DateTime.nowAsDate }
  yield* transactions.run(
    Effect.gen(function* () {
      yield* store.insert(note)
      yield* queueMessage(NOTE_CREATED_MESSAGE)
    }),
  )
  yield* events.publish(note)
  return note
})

export const getNote = Effect.fn('notes.get')(function* (id: string) {
  const store = yield* NoteStore
  const found = yield* store.find(id)
  if (!found) return yield* new NoteNotFound({ id })
  return found
})

/** `GET /notes`: the newest notes; there is no paging yet. */
export const listNotes = NoteStore.use((store) => store.list(NOTE_LIST_LIMIT)).pipe(
  Effect.withSpan('notes.list'),
)
