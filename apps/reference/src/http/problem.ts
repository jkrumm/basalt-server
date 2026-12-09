/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. `errorProblem` is the app's
 * `onError`: it answers a tagged error of the services, a validation, an unknown route and a defect, in one place.
 */
import { Problem, problemResponse, type ProblemDocument } from 'basalt-server/elysia'
import * as Predicate from 'effect/Predicate'
import { ValidationError } from 'elysia'
import type { NoteNotFound } from '../services/notes.ts'
import { ClientGone } from './run.ts'

export { Problem }

/** What every route behind the guard can answer besides its own statuses. */
export const guardedProblems = { 401: Problem, 500: Problem } as const

/** The services' tagged errors. A tag with no document does not compile. */
type AppError = NoteNotFound

const TAGGED = {
  NoteNotFound: {
    status: 404,
    type: 'note_not_found',
    title: 'Not Found',
    detail: 'No note has this id.',
  },
} as const satisfies { readonly [Tag in AppError['_tag']]: ProblemDocument }

const TAGS = Object.keys(TAGGED) as (keyof typeof TAGGED)[]

function taggedDocument(error: unknown): ProblemDocument | undefined {
  const tag = TAGS.find((each) => Predicate.isTagged(error, each))
  return tag === undefined ? undefined : TAGGED[tag]
}

function statusOf(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('status' in error)) return 500
  return typeof error.status === 'number' ? error.status : 500
}

/** What a client error is called, and what it says. A validation names the part that failed. */
function clientError(error: unknown, status: number) {
  if (error instanceof ValidationError) {
    const detail = `The request ${error.type ?? 'input'} does not match its schema.`
    return { type: 'validation', title: 'Unprocessable Content', detail }
  }
  if (status === 404) {
    return { type: 'not_found', title: 'Not Found', detail: 'No route serves this request.' }
  }
  return { type: 'bad_request', title: 'Bad Request', detail: 'The request could not be read.' }
}

/** The answer to a thrown error. Nothing of the error reaches the body of a server error. */
export function errorProblem(error: unknown, report: (error: unknown) => void): Response {
  // Nobody reads it: the connection is gone.
  if (error instanceof ClientGone) return new Response(null, { status: 499 })
  const tagged = taggedDocument(error)
  if (tagged) return problemResponse(tagged)
  const status = statusOf(error)
  if (status >= 500) {
    report(error)
    return problemResponse({
      status: 500,
      type: 'internal_server_error',
      title: 'Internal Server Error',
      detail: 'The server could not complete the request.',
    })
  }
  return problemResponse({ status, ...clientError(error, status) })
}
