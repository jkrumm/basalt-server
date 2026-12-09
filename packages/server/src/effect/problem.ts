/**
 * The answer to a thrown error, in one place: a tagged error of the services, a validation, an unknown route and a
 * defect all become an RFC 9457 problem document (`problemResponse`). `elysia` is the edge's, so this file is the edge's too.
 */
import * as Cause from 'effect/Cause'
import * as Predicate from 'effect/Predicate'
import { ConnectionError, isSqlError } from 'effect/sql/SqlError'
import { ValidationError } from 'elysia'
import { problemResponse, type ProblemDocument } from '../elysia/problem.ts'
import { ClientGone } from './run.ts'

/** One document per tag of `Tagged`: a tag with no document does not compile. */
export type TaggedProblems<Tagged extends { readonly _tag: string }> = {
  readonly [Tag in Tagged['_tag']]: ProblemDocument
}

function statusOf(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('status' in error)) return 500
  return typeof error.status === 'number' ? error.status : 500
}

/**
 * What a Postgres or socket error carries when the server is away, refuses to start a session or ends one: shutdown
 * (57P01, 57P02), starting up (57P03), a connection class (08) and the socket's own. They count only inside a SQL error:
 * the same socket code from an HTTP upstream is no database outage.
 */
const AWAY_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
])

/**
 * A connection the database refused or lost, however it is wrapped: a driver's error, a `Cause` that holds the SQL
 * error (what Drizzle's Effect driver raises), or the SQL error's own reason. `inSql` is whether a SQL error has been
 * passed on the way down.
 */
function isDatabaseUnavailable(error: unknown, inSql = false, depth = 0): boolean {
  if (depth > 6 || typeof error !== 'object' || error === null) return false
  if (Cause.isCause(error)) {
    return error.reasons.some((reason) =>
      Predicate.isTagged(reason, 'Fail')
        ? isDatabaseUnavailable(reason.error, inSql, depth + 1)
        : Predicate.isTagged(reason, 'Die') &&
          isDatabaseUnavailable(reason.defect, inSql, depth + 1),
    )
  }
  if (error instanceof ConnectionError) return true
  if (inSql && 'code' in error && typeof error.code === 'string') {
    if (AWAY_CODES.has(error.code) || error.code.startsWith('08')) return true
  }
  const inside = inSql || isSqlError(error)
  if (isSqlError(error)) return isDatabaseUnavailable(error.reason, inside, depth + 1)
  return 'cause' in error && isDatabaseUnavailable(error.cause, inside, depth + 1)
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
 * reads; a database that is away gets a 503 `database_unavailable` with `Retry-After`, which is no defect to report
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
