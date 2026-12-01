/**
 * The OpenAPI document of the routes, made by `@elysia/openapi`'s generator (Elysia 2's core makes
 * none). The plugin itself is not mounted: it serves a documentation page that loads scripts from a CDN.
 * `scripts/openapi.ts` writes what the route answers to `openapi.json`.
 */
import { toOpenAPISchema } from '@elysia/openapi'
import { Elysia, t, type AnyElysia } from 'elysia'
import { guardedProblems, PROBLEM_TYPE } from './problem.ts'

export const OPENAPI_PATH = '/openapi.json'

/** The generator calls every response `application/json`; these schemas, by title, are not. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  Problem: PROBLEM_TYPE,
  NoteEvent: 'text/event-stream',
}

type Content = Record<string, { schema?: { title?: string } }>
type Operation = { responses: Record<string, { content?: Content }> }

const isOperation = (value: unknown): value is Operation =>
  typeof value === 'object' && value !== null && 'responses' in value

function withContentTypes(operation: Operation): void {
  for (const response of Object.values(operation.responses)) {
    const json = response.content?.['application/json']
    const type = CONTENT_TYPES[json?.schema?.title ?? '']
    if (json && type) response.content = { [type]: json }
  }
}

export function openApiDocument(app: AnyElysia) {
  const { paths, components } = toOpenAPISchema(app)
  for (const path of Object.values(paths)) {
    for (const operation of Object.values(path ?? {})) {
      if (isOperation(operation)) withContentTypes(operation)
    }
  }
  return {
    openapi: '3.1.2',
    info: { title: 'basalt reference', version: '0.0.0' },
    security: [{ bearer: [] }],
    paths,
    components: {
      ...components,
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    },
  }
}

/** `GET /openapi.json`, behind the guard like every other route. `app` is read at the request. */
export function openApiRoutes(app: () => AnyElysia) {
  return new Elysia().get(
    OPENAPI_PATH,
    {
      response: { 200: t.Record(t.String(), t.Unknown()), ...guardedProblems },
      detail: { hide: true },
    },
    (): Record<string, unknown> => openApiDocument(app()),
  )
}
