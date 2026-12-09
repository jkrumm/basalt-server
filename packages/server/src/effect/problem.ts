/**
 * The answer to a thrown error, in one place: a tagged error of the services, a validation, an unknown route and a
 * defect all become an RFC 9457 problem document (`problemResponse`). `elysia` is the edge's, so this file is the edge's too.
 */
import * as Predicate from 'effect/Predicate'
import { ValidationError } from 'elysia'
import { problemResponse, type ProblemDocument } from '../elysia/problem.ts'
import { isDatabaseUnavailable } from './outage.ts'
import { ClientGone } from './run.ts'

/** One document per tag of `Tagged`: a tag with no document does not compile. */
export type TaggedProblems<Tagged extends { readonly _tag: string }> = {
  readonly [Tag in Tagged['_tag']]: ProblemDocument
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

/**
 * The app's `onError`: `createErrorProblem<AppError>(documents)(error, report)`. A client that left gets a 499 nobody
 * reads; a database that is away (`isDatabaseUnavailable`) gets a 503 `database_unavailable` with `Retry-After`, which is no defect to report
 * (the outage shows on the request span and in `/health`); nothing of any other server error reaches the body, which
 * `report` receives instead.
 */
export function createErrorProblem<Tagged extends { readonly _tag: string }>(
  documents: TaggedProblems<Tagged>,
): (error: unknown, report: (error: unknown) => void) => Response {
  const byTag: Readonly<Record<string, ProblemDocument>> = documents
  const tags = Object.keys(byTag)
  return (error, report) => {
    if (error instanceof ClientGone) return new Response(null, { status: 499 })
    const tag = tags.find((each) => Predicate.isTagged(error, each))
    const tagged = tag === undefined ? undefined : byTag[tag]
    if (tagged) return problemResponse(tagged)
    if (isDatabaseUnavailable(error)) {
      return problemResponse(
        {
          status: 503,
          type: 'database_unavailable',
          title: 'Service Unavailable',
          detail: 'The database cannot be reached now. Try again shortly.',
        },
        { 'retry-after': '1' },
      )
    }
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
}
