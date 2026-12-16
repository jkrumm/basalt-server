/**
 * Error messages kept out of exported log records. A message can carry what a user typed or a row's values, and
 * Effect puts a failure's message into `exception.message` and into every header of `exception.stacktrace`.
 */
import type { LogRecordProcessor } from '@opentelemetry/sdk-logs'

const MESSAGE = 'exception.message'
const STACK = 'exception.stacktrace'

/** `at`, then a location with a line and a column, or `native`: a message line that only starts with "at" is none. */
const FRAME =
  /^\s*at (?:.*\()?(?:async )?(?:(?:file:|node:|bun:|native|unknown|\/|[A-Za-z]:\\).*:\d+:\d+|native)\)?(?: \{)?$/

/** The frame lines of a stack, from after its message: a message can run over lines that look like frames. */
function frames(stack: string, message: unknown): string {
  const at = typeof message === 'string' && message !== '' ? stack.indexOf(message) : -1
  return (at < 0 ? stack : stack.slice(at + String(message).length))
    .split('\n')
    .filter((line) => FRAME.test(line))
    .map((line) => line.replace(/ \{$/, ''))
    .join('\n')
}

/**
 * For `logRecordProcessors` of `startTelemetry`: a record leaves without `exception.message`, and its
 * `exception.stacktrace` as the frame lines alone (none left: no attribute). `exception.type` stays. It covers the
 * `exception.*` attributes, so `loggingLayer`, `createLog` and the lifecycle's records; a message a server writes
 * into a body or an attribute of its own is not seen.
 */
export const dropLogErrorMessages: LogRecordProcessor = {
  onEmit({ attributes }) {
    const stack = attributes[STACK]
    const message = attributes[MESSAGE]
    delete attributes[MESSAGE]
    if (stack === undefined) return
    const kept = typeof stack === 'string' ? frames(stack, message) : ''
    if (kept === '') delete attributes[STACK]
    else attributes[STACK] = kept
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
}
