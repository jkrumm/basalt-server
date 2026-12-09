/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. `errorProblem` is the app's
 * `onError`: it answers a tagged error of the services, a validation, an unknown route and a defect, in one place.
 */
import { createErrorProblem } from 'basalt-server/effect'
import { Problem } from 'basalt-server/elysia'
import type { UpstreamUnavailable } from '../services/upstream.ts'

export { Problem }

/** What every route behind the guard can answer besides its own statuses. */
export const guardedProblems = { 401: Problem, 500: Problem } as const

/** The services' tagged errors. A tag with no document does not compile. */
type AppError = UpstreamUnavailable

export const errorProblem = createErrorProblem<AppError>({
  UpstreamUnavailable: {
    status: 502,
    type: 'upstream_unavailable',
    title: 'Bad Gateway',
    detail: 'The upstream service did not answer.',
  },
})
