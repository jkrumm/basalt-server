/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. `errorProblem` is the app's
 * `onError`: it answers a tagged error of the services, a validation, an unknown route and a defect, in one place.
 */
import { Problem } from 'basalt-server/elysia'
import { createErrorProblem } from 'basalt-server/effect'
import type { NoteNotFound } from '../services/notes.ts'

export { Problem }

/** What every route behind the guard can answer besides its own statuses. */
export const guardedProblems = { 401: Problem, 500: Problem } as const

/** The services' tagged errors. A tag with no document does not compile. */
type AppError = NoteNotFound

export const errorProblem = createErrorProblem<AppError>({
  NoteNotFound: {
    status: 404,
    type: 'note_not_found',
    title: 'Not Found',
    detail: 'No note has this id.',
  },
})
