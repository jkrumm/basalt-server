/** The notes resource and its event stream. Route schemas are Elysia's `t`. */
import { sseResponse } from 'basalt-server/elysia'
import { Elysia, t } from 'elysia'
import type { Static } from 'typebox'
import { createNote, getNote, listNotes, NOTE_BODY_MAX, type NotePorts } from '../app/notes.ts'
import type { Note } from '../ports/notes.ts'
import { guardedProblems, Problem, problem } from './problem.ts'

const newNote = t.Object({
  body: t.String({
    minLength: 1,
    maxLength: NOTE_BODY_MAX,
    // `maxLength` counts graphemes here, the pattern code points, which bounds what is stored. Postgres
    // text holds no NUL: refused here, not as a failed insert.
    pattern: `^[^\\x00]{1,${NOTE_BODY_MAX}}$`,
  }),
})

const noteParams = t.Object({ id: t.String({ format: 'uuid' }) })

const note = t.Object({
  id: t.String({ format: 'uuid' }),
  body: t.String(),
  createdAt: t.String({ format: 'date-time' }),
})

const noteList = t.Object({ notes: t.Array(note) })

/**
 * One frame of the stream. The schema describes the whole frame, not its data: one for the data alone
 * silently strips it. The title gives it the event stream content type in `openapi.ts`.
 */
const noteEvent = t.Union(
  [
    t.Object({ event: t.Literal('ready'), data: t.Object({}) }),
    t.Object({ event: t.Literal('note'), data: note }),
  ],
  { title: 'NoteEvent' },
)

/**
 * The same schema, typed as the stream it describes: a response schema's type wins over the generator's,
 * so Eden would otherwise read the answer as one frame.
 */
const noteEvents = t.Unsafe<AsyncGenerator<Static<typeof noteEvent>>>(noteEvent)

const answer = (stored: Note) => ({
  id: stored.id,
  body: stored.body,
  createdAt: stored.createdAt.toISOString(),
})

export function noteRoutes<Tx>(ports: NotePorts<Tx>) {
  // Full paths, not a prefix: a prefix would put `/notes/` in the document.
  return new Elysia()
    .post(
      '/notes',
      {
        // JSON only, so the document does not offer form encodings.
        parse: 'json',
        body: newNote,
        response: { 201: note, 400: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ body, status }) => status(201, answer(await createNote(ports, body))),
    )
    .get('/notes', { response: { 200: noteList, ...guardedProblems } }, async () => ({
      notes: (await listNotes(ports)).map(answer),
    }))
    .get(
      '/notes/events',
      { response: { 200: noteEvents, ...guardedProblems } },
      ({ request, server }) => {
        // Bun closes a connection that is quiet for 10 s.
        server?.timeout(request, 0)
        return sseResponse(
          async function* (signal) {
            const subscription = ports.feed.subscribe(signal)
            try {
              // The first frame says the stream is subscribed.
              yield { event: 'ready', data: {} }
              for await (const created of subscription.notes) {
                yield { event: 'note', data: answer(created) }
              }
            } finally {
              subscription.close()
            }
          },
          { signal: request.signal },
        )
      },
    )
    .get(
      '/notes/:id',
      {
        params: noteParams,
        response: { 200: note, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ params }) => {
        const found = await getNote(ports, params.id)
        return 'error' in found
          ? problem(404, found.error, 'Not Found', 'No note has this id.')
          : answer(found)
      },
    )
}
