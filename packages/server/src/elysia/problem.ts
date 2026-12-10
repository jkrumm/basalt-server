/** The one error body: an RFC 9457 problem document, `{type, title, status, detail}`, the shape Elysia 2 gives its own. */
import { t, ValidationError } from 'elysia'

export const PROBLEM_TYPE = 'application/problem+json'

/** A route's response schema for an error status. The title tells the contract check which content type it is. */
export const Problem = t.Object(
  { type: t.String(), title: t.String(), status: t.Integer(), detail: t.String() },
  { title: 'Problem' },
)

export type ProblemDocument = {
  readonly status: number
  /** a lower snake case code */
  readonly type: string
  readonly title: string
  readonly detail: string
}

/**
 * The document as a bare `Response`, for a hook that runs before routing and for an error mapper. A handler
 * that answers inside a route returns `problem()` of `elysia` instead, so its schema and Eden see it.
 */
export function problemResponse(
  document: ProblemDocument,
  headers: Readonly<Record<string, string>> = {},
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

/**
 * The `onError` of a server without Effect: `.onError(({ error }) => problemFromError(error, report))`. A server
 * error (a thrown value with no `status` is one) goes to `report`, and nothing of it reaches the body; any other
 * error is the client's and is not reported.
 */
export function problemFromError(error: unknown, report: (error: unknown) => void): Response {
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
