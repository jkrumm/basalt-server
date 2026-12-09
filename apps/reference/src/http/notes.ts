/**
 * The notes resource and its event stream. `POST /notes` takes an Effect Schema, derived from the table, through
 * Standard Schema; the other routes keep Elysia's `t`. A route runs a program of the services and answers its value.
 */
import {
  optionalJson,
  problemResponse,
  SSE_HEARTBEAT_MS,
  sseResponse,
  sseSchema,
  type Feed,
} from 'basalt-server/elysia'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { Elysia, t } from 'elysia'
import type { Note } from '../core/notes.ts'
import type { AppServices } from '../services/layer.ts'
import { createNote, getNote, listNotes, NoteEvents } from '../services/notes.ts'
import { NewNote } from '../services/schema.ts'
import { summarizeNote, summarizeNotes } from '../services/summary.ts'
import { answer } from './answer.ts'
import { guardedProblems, Problem } from './problem.ts'
import type { NoteSockets } from './socket.ts'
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

const maxWords = t.Integer({ minimum: 5, maximum: 200 })

const summary = t.Object({ id: t.String({ format: 'uuid' }), summary: t.String() })

/** The services tell new notes to the open streams through the feed. */
export const noteEvents = (feed: Feed<Note>) =>
  Layer.succeed(
    NoteEvents,
    NoteEvents.of({ publish: (created) => Effect.sync(() => feed.publish(created)) }),
  )

export type NoteRoutesDeps = {
  readonly run: Run<AppServices>
  readonly feed: Feed<Note>
  readonly sockets: NoteSockets
  /** a quiet event stream sends a comment line this often; default the package's */
  readonly heartbeatMs?: number
}

export function noteRoutes({ run, feed, sockets, heartbeatMs = SSE_HEARTBEAT_MS }: NoteRoutesDeps) {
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
          { signal: request.signal, heartbeatMs },
        )
      },
    )
    .get(
      '/notes/socket',
      {
        // An upgrade answers 101 from Bun, outside the schema; a plain GET is told what the route is for.
        response: { 426: Problem, ...guardedProblems },
        detail: { hide: true },
      },
      ({ request, server }) =>
        server && sockets.upgrade(request, server)
          ? undefined
          : problemResponse(
              {
                status: 426,
                type: 'upgrade_required',
                title: 'Upgrade Required',
                detail: 'This route serves WebSocket connections.',
              },
              { upgrade: 'websocket' },
            ),
    )
    .post(
      '/notes/summaries',
      {
        parse: 'json',
        body: t.Object({
          ids: t.Array(t.String({ format: 'uuid' }), { minItems: 1, maxItems: 20 }),
          maxWords: t.Optional(maxWords),
        }),
        response: {
          200: t.Object({ summaries: t.Array(summary) }),
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ body, request }) => ({
        summaries: await run(summarizeNotes(body.ids, { maxWords: body.maxWords }), request),
      }),
    )
    .post(
      '/notes/:id/summary',
      {
        // The body may be left out: `optionalJson` reads an empty one as `{}`.
        parse: optionalJson,
        params: noteParams,
        body: t.Object({ maxWords: t.Optional(maxWords) }),
        response: { 200: summary, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ params, body, request }) =>
        run(summarizeNote(params.id, { maxWords: body.maxWords }), request),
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
