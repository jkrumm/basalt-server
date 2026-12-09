import type { Note } from '../core/notes.ts'

/** A note as the edge shows it: the JSON of the routes, the event stream and the socket. */
export const answer = (stored: Note) => ({
  id: stored.id,
  body: stored.body,
  createdAt: stored.createdAt.toISOString(),
})
