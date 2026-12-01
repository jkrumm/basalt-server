/**
 * `GET /openapi.json`: the document of the routes, made by the package's contract check. The plugin of
 * `@elysia/openapi` is not mounted: it serves a documentation page that loads scripts from a CDN.
 * `scripts/openapi.ts` compares what the routes answer with the committed `openapi.json`.
 */
import { openApiDocument } from 'basalt-server/elysia'
import { Elysia, t, type AnyElysia } from 'elysia'
import { guardedProblems } from './problem.ts'

export const OPENAPI_PATH = '/openapi.json'

/** What the document says about this app; the check and the route read the same. */
export const OPENAPI_INFO = {
  title: 'basalt reference',
  version: '0.0.0',
  /** Schemas by title that are not JSON: the stream of `GET /notes/events`. */
  contentTypes: { NoteEvent: 'text/event-stream' },
  /** The one error answer that is no problem document: `/health` while draining. */
  nonProblem: ['GET /health 503'],
} as const

/** `GET /openapi.json`, behind the guard like every other route. `app` is read at the request. */
export function openApiRoutes(app: () => AnyElysia) {
  return new Elysia().get(
    OPENAPI_PATH,
    {
      response: { 200: t.Record(t.String(), t.Unknown()), ...guardedProblems },
      detail: { hide: true },
    },
    async (): Promise<Record<string, unknown>> => ({
      ...(await openApiDocument(app(), OPENAPI_INFO)),
    }),
  )
}
