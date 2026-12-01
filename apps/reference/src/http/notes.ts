/** The notes resource. Route schemas are Zod until the contract moves them to Elysia's `t`. */
import { Elysia } from 'elysia'
import { z } from 'zod'
import { createNote, getNote, listNotes, NOTE_BODY_MAX, type NotePorts } from '../app/notes.ts'
import type { Note } from '../ports/notes.ts'
import { problem } from './problem.ts'

const newNote = z.object({
  body: z
    .string()
    .min(1)
    .max(NOTE_BODY_MAX)
    // Postgres text holds no NUL: refuse it here, not as a failed insert.
    .refine((body) => !body.includes('\u0000'), 'must not contain a NUL character'),
})

const noteParams = z.object({ id: z.uuid() })

const answer = (note: Note) => ({
  id: note.id,
  body: note.body,
  createdAt: note.createdAt.toISOString(),
})

export function noteRoutes<Tx>(ports: NotePorts<Tx>) {
  return new Elysia({ prefix: '/notes' })
    .post('/', { body: newNote }, async ({ body, status }) =>
      status(201, answer(await createNote(ports, body))),
    )
    .get('/', async () => ({ notes: (await listNotes(ports)).map(answer) }))
    .get('/:id', { params: noteParams }, async ({ params }) => {
      const note = await getNote(ports, params.id)
      return 'error' in note ? problem(404, note.error, 'Note not found') : answer(note)
    })
}
