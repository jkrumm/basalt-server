/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. A handler returns
 * `problem()`, so the route's response schema and Eden see it; `errorProblem` maps what was thrown.
 */
import { problem as elysiaProblem, t, ValidationError } from 'elysia'

export const PROBLEM_TYPE = 'application/problem+json'

/** The title names the schema: `openapi.ts` gives it the problem content type. */
export const Problem = t.Object(
  { type: t.String(), title: t.String(), status: t.Integer(), detail: t.String() },
  { title: 'Problem' },
)

/** What every route behind the guard can answer besides its own statuses. */
export const guardedProblems = { 401: Problem, 500: Problem } as const

export function problem<const Status extends number>(
  status: Status,
  type: string,
  title: string,
  detail: string,
) {
  return elysiaProblem(status, { type, title, detail })
}

/**
 * The same document as a bare `Response`, for a hook that runs before routing and for the error mapper,
 * whose own status types would otherwise widen every route's for a caller.
 */
export function problemResponse(
  document: { status: number; type: string; title: string; detail: string },
  headers: Record<string, string> = {},
): Response {
  const { status, type, title, detail } = document
  return new Response(JSON.stringify({ type, title, status, detail }), {
    status,
    headers: { ...headers, 'content-type': PROBLEM_TYPE },
  })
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
