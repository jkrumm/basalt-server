/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. `errorProblem` is the app's
 * `onError`: it answers a tagged error of the services, a validation, an unknown route and a defect, in one place.
 */
import { Problem } from 'basalt-server/elysia'
import { createErrorProblem } from 'basalt-server/effect'
import type { NoteNotFound } from '../services/notes.ts'
import type { SummaryUnavailable } from '../services/summary.ts'

export { Problem }

/**
 * What every route behind the guard can answer besides its own statuses: a 503 is the database being away
 * (`createErrorProblem` answers it for a lost connection).
 */
export const guardedProblems = { 401: Problem, 500: Problem, 503: Problem } as const

/** The services' tagged errors. A tag with no document does not compile. */
type AppError = NoteNotFound | SummaryUnavailable

export const errorProblem = createErrorProblem<AppError>({
  NoteNotFound: {
    status: 404,
    type: 'note_not_found',
    title: 'Not Found',
    detail: 'No note has this id.',
  },
  // The reason (rate limited, circuit open, timeout) stays on the span: it says nothing a client can act on.
  SummaryUnavailable: {
    status: 503,
    type: 'summary_unavailable',
    title: 'Service Unavailable',
    detail: 'The summary service cannot answer now.',
  },
})
