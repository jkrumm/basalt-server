/** How a route runs a program of the services: on the process's one runtime, interrupted when the client leaves. */
import * as Cause from 'effect/Cause'
import type * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type * as ManagedRuntime from 'effect/ManagedRuntime'

/** A program ended because the client left: nothing to answer and nothing to report. */
export class ClientGone extends Error {
  override readonly name = 'ClientGone'
}

export type Run<R> = <A, E>(program: Effect.Effect<A, E, R>, request: Request) => Promise<A>

/**
 * The request's abort signal interrupts the program. A failure is thrown as the error itself, a tagged error or a
 * defect, for the app's `onError` to answer in one place (`createErrorProblem`).
 */
export function runner<R, ER>(runtime: ManagedRuntime.ManagedRuntime<R, ER>): Run<R> {
  return async (program, request) => {
    const exit = await runtime.runPromiseExit(program, { signal: request.signal })
    if (Exit.isSuccess(exit)) return exit.value
    if (Cause.hasInterruptsOnly(exit.cause))
      throw new ClientGone('the client left before the answer')
    throw Cause.squash(exit.cause)
  }
}
