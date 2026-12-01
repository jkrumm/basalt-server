/** The notes use cases: plain functions over ports. They return a value or a typed error. */
import type { Clock, Ids } from '../ports/clock.ts'
import type { Note, NoteStore } from '../ports/notes.ts'

export const NOTE_BODY_MAX = 2000
/** `GET /notes` answers the newest this many; there is no paging yet. */
export const NOTE_LIST_LIMIT = 100

export type NotePorts = { readonly notes: NoteStore; readonly clock: Clock; readonly ids: Ids }

export type NoteNotFound = { readonly error: 'note_not_found' }

export async function createNote(ports: NotePorts, input: { body: string }): Promise<Note> {
  const note: Note = { id: ports.ids.next(), body: input.body, createdAt: ports.clock.now() }
  await ports.notes.insert(note)
  return note
}

export async function getNote(ports: NotePorts, id: string): Promise<Note | NoteNotFound> {
  return (await ports.notes.find(id)) ?? { error: 'note_not_found' }
}

export async function listNotes(ports: NotePorts): Promise<readonly Note[]> {
  return ports.notes.list(NOTE_LIST_LIMIT)
}
