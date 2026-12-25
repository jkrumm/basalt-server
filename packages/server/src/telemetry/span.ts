/** A span around a piece of work, for code without Effect. */
import { SpanStatusCode, trace, type Span, type SpanOptions } from '@opentelemetry/api'
import { errorType } from './error-type.ts'

export type WithSpanOptions = Pick<SpanOptions, 'attributes' | 'kind'> & {
  /** false: a throw records no exception event; error.type and the error status stay. Default true. */
  recordException?: boolean
}

/**
 * Runs `fn` inside a new span, a child of the active one, and ends it when `fn` settles. A throw is recorded on the
 * span (unless `recordException` is false) and rethrown. The error status has no message: a message can hold a secret, and the recorded exception is
 * what a span processor scrubs.
 */
export function withSpan<T>(
  name: string,
  { recordException = true, ...options }: WithSpanOptions,
  fn: (span: Span) => T | Promise<T>,
): Promise<T> {
  return trace.getTracer('basalt-server').startActiveSpan(name, options, async (span) => {
    try {
      return await fn(span)
    } catch (error) {
      if (recordException) {
        span.recordException(error instanceof Error ? error : String(error))
      }
      span.setAttribute('error.type', errorType(error))
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
}
