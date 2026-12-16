import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'

/**
 * Tells an unexpected failure. The cause goes beside the line, never into it: the record's `exception.*` attributes
 * are what `dropLogErrorMessages` scrubs, and the body leaves as it is written.
 */
export const report = (cause: Cause.Cause<unknown>) => Effect.logError('failed', cause)
