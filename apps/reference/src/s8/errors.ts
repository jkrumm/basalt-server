/**
 * The error model: a use case fails with a tagged error in the Effect error channel, and one boundary turns
 * the tag into a problem document. A tag with no document does not compile. A defect is not caught here: the
 * promise rejects and the app's `onError` answers 500, as for any throw.
 */
import { problemResponse, type ProblemDocument } from 'basalt-server/elysia'
import { Data, Effect, type ManagedRuntime } from 'effect'

export class NoteNotFound extends Data.TaggedError('NoteNotFound')<{ readonly id: string }> {}

export type AppError = NoteNotFound

const DOCUMENTS: { readonly [Tag in AppError['_tag']]: ProblemDocument } = {
  NoteNotFound: {
    status: 404,
    type: 'note_not_found',
    title: 'Not Found',
    detail: 'No note has this id.',
  },
}

/** Runs one route's program on the process's runtime; the request's abort interrupts it. */
export function runner<R>(runtime: ManagedRuntime.ManagedRuntime<R, never>) {
  return <A, E extends AppError>(program: Effect.Effect<A, E, R>, request: Request) =>
    runtime.runPromise(
      program.pipe(
        Effect.catch((error: E) => Effect.succeed(problemResponse(DOCUMENTS[error._tag]))),
      ),
      { signal: request.signal },
    )
}
