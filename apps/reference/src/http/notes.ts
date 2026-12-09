/**
 * The notes resource and its event stream. `POST /notes` takes an Effect Schema, derived from the table, through
 * Standard Schema; the other routes keep Elysia's `t`. A route runs a program of the services and answers its value.
 */
import { sseResponse, sseSchema, type Feed } from 'basalt-server/elysia'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { Elysia, t } from 'elysia'
import type { Note } from '../core/notes.ts'
import type { AppServices } from '../services/layer.ts'
import { createNote, getNote, listNotes, NoteEvents } from '../services/notes.ts'
import { NewNote } from '../services/schema.ts'
import { guardedProblems, Problem } from './problem.ts'
import type { Run } from 'basalt-server/effect'

/** Validation and its JSON Schema: Elysia reads `~standard.validate`, the document `~standard.jsonSchema`. */
const newNote = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(NewNote))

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

/** The services tell new notes to the open streams through the feed. */
export const noteEvents = (feed: Feed<Note>) =>
  Layer.succeed(
    NoteEvents,
    NoteEvents.of({ publish: (created) => Effect.sync(() => feed.publish(created)) }),
  )

export type NoteRoutesDeps = { readonly run: Run<AppServices>; readonly feed: Feed<Note> }

export function noteRoutes({ run, feed }: NoteRoutesDeps) {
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
      async ({ body, status, request }) =>
        status(201, answer(await run(createNote(body), request))),
    )
    .get('/notes', { response: { 200: noteList, ...guardedProblems } }, async ({ request }) => ({
      notes: (await run(listNotes, request)).map(answer),
    }))
    .get(
      '/notes/events',
      { response: { 200: sseSchema(noteEvent), ...guardedProblems } },
      ({ request, server }) => {
        // Bun closes a connection that is quiet for 10 s.
        server?.timeout(request, 0)
        return sseResponse(
          async function* (signal) {
            const subscription = feed.subscribe(signal)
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
      async ({ params, request }) => answer(await run(getNote(params.id), request)),
    )
}
