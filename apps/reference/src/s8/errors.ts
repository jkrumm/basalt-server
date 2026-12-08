/**
 * The error model: a use case fails with a tagged error in the Effect error channel, and one boundary turns
 * the tag into a problem document. A tag with no document does not compile. A defect is not caught here: the
 * promise rejects and the app's `onError` answers 500, as for any throw.
 */
import type { ProblemDocument } from 'basalt-server/elysia'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type * as ManagedRuntime from 'effect/ManagedRuntime'
import { problem } from '../http/problem.ts'

export class NoteNotFound extends Data.TaggedError('NoteNotFound')<{ readonly id: string }> {}

export type AppError = NoteNotFound

const DOCUMENTS = {
  NoteNotFound: {
    status: 404,
    type: 'note_not_found',
    title: 'Not Found',
    detail: 'No note has this id.',
  },
} as const satisfies { readonly [Tag in AppError['_tag']]: ProblemDocument }

/** What a program's errors answer as. The literal status is checked against the route's response schema. */
type Answer<E extends AppError> = E extends AppError
  ? ReturnType<typeof problem<(typeof DOCUMENTS)[E['_tag']]['status']>>
  : never

function answerOf<E extends AppError>(error: E) {
  const { status, type, title, detail } = DOCUMENTS[error._tag as E['_tag']]
  return problem(status, type, title, detail) as Answer<E>
}

/** Runs one route's program on the process's runtime; the request's abort interrupts it. */
export function runner<R>(runtime: ManagedRuntime.ManagedRuntime<R, never>) {
  return <A, E extends AppError>(program: Effect.Effect<A, E, R>, request: Request) =>
    runtime.runPromise(
      program.pipe(
        Effect.catch((error: E) => Effect.succeed(answerOf(error))),
      ),
      { signal: request.signal },
    )
}
