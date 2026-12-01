/** The one error body: an RFC 9457 problem document, `{type, title, status, detail}`, the shape Elysia 2 gives its own. */
import { t } from 'elysia'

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
