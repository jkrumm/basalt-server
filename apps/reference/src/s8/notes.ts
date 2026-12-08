/** Spike S8: the notes routes with an Effect program per route. The schemas are the app's, unchanged. */
import { sseResponse, sseSchema } from 'basalt-server/elysia'
import * as Effect from 'effect/Effect'
import type * as ManagedRuntime from 'effect/ManagedRuntime'
import { Elysia, t } from 'elysia'
import { createNote, getNote, listNotes, NOTE_BODY_MAX, type NotePorts } from '../app/notes.ts'
import { guardedProblems, Problem } from '../http/problem.ts'
import type { Note } from '../ports/notes.ts'
import { NoteNotFound, runner } from './errors.ts'
import { Notes } from './services.ts'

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

const answer = (stored: Note) => ({
  id: stored.id,
  body: stored.body,
  createdAt: stored.createdAt.toISOString(),
})

const create = (input: { body: string }) =>
  Effect.gen(function* () {
    const ports = yield* Notes
    return answer(yield* Effect.promise(() => createNote(ports, input)))
  })

const list = Effect.gen(function* () {
  const ports = yield* Notes
  return { notes: (yield* Effect.promise(() => listNotes(ports))).map(answer) }
})

const read = (id: string) =>
  Effect.gen(function* () {
    const ports = yield* Notes
    const found = yield* Effect.promise(() => getNote(ports, id))
    if ('error' in found) return yield* new NoteNotFound({ id })
    return answer(found)
  })

export function noteRoutes<Tx>(
  ports: NotePorts<Tx>,
  runtime: ManagedRuntime.ManagedRuntime<Notes, never>,
) {
  const run = runner(runtime)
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
      async ({ body, status, request }) => status(201, await run(create(body), request)),
    )
    .get('/notes', { response: { 200: noteList, ...guardedProblems } }, ({ request }) =>
      run(list, request),
    )
    .get(
      '/notes/events',
      { response: { 200: sseSchema(noteEvent), ...guardedProblems } },
      ({ request, server }) => {
        // Bun closes a connection that is quiet for 10 s.
        server?.timeout(request, 0)
        return sseResponse(
          async function* (signal) {
            const subscription = ports.feed.subscribe(signal)
            try {
              // The first frame says the stream is subscribed.
              yield { event: 'ready', data: {} }
              for await (const created of subscription.items) {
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
      ({ params, request }) => run(read(params.id), request),
    )
}
