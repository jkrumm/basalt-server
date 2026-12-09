import { errorLine } from 'basalt-server/lifecycle'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'

/** Tells an unexpected failure as one line, the way the process reports every other one. */
export const report = (cause: Cause.Cause<unknown>) =>
  Effect.logError(`failed: ${errorLine(Cause.squash(cause))}`)
