/** The notes use cases: plain functions over ports. They return a value or a typed error. */
import type { Clock, Ids } from '../ports/clock.ts'
import type { Note, NoteStore } from '../ports/notes.ts'
import type { Transactions } from '../ports/transactions.ts'
import { queueMessage, type OutboxPorts } from './delivery.ts'
import type { NoteFeed } from './note-feed.ts'

export const NOTE_BODY_MAX = 2000
/** `GET /notes` answers the newest this many; there is no paging yet. */
export const NOTE_LIST_LIMIT = 100

export type NotePorts<Tx> = OutboxPorts<Tx> & {
  readonly notes: NoteStore<Tx>
  readonly transactions: Transactions<Tx>
  readonly clock: Clock
  readonly ids: Ids
  readonly feed: NoteFeed
}

export type NoteNotFound = { readonly error: 'note_not_found' }

/**
 * What a new note tells the mail gateway: its daily analytics summary, a real route of five integers.
 * The counters are a stand-in (one note, one room); no note text leaves the app.
 */
export const NOTE_CREATED_MESSAGE = {
  path: '/fpp-daily-analytics',
  body: { votes: 0, estimations: 0, rooms: 1, unique_users: 1, page_views: 0 },
} as const

/**
 * The note, its outbox message and the delivery job commit together or not at all; listeners hear of it
 * only after that.
 */
export async function createNote<Tx>(ports: NotePorts<Tx>, input: { body: string }): Promise<Note> {
  const note: Note = { id: ports.ids.next(), body: input.body, createdAt: ports.clock.now() }
  await ports.transactions.run(async (tx) => {
    await ports.notes.insert(tx, note)
    await queueMessage(ports, tx, NOTE_CREATED_MESSAGE)
  })
  ports.feed.publish(note)
  return note
}

export async function getNote<Tx>(ports: NotePorts<Tx>, id: string): Promise<Note | NoteNotFound> {
  return (await ports.notes.find(id)) ?? { error: 'note_not_found' }
}

export async function listNotes<Tx>(ports: NotePorts<Tx>): Promise<readonly Note[]> {
  return ports.notes.list(NOTE_LIST_LIMIT)
}
