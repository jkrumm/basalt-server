/**
 * The package's own span processor: what every span of a server gets before a processor of the server's own
 * sees it, and before the exporter does.
 */
import { SpanStatusCode } from '@opentelemetry/api'
import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace'

/**
 * An error span without `error.type` takes it from its first exception event that has a non-empty `exception.type`, which `exception.type` the SDK
 * set to the error's `code` when it has one, else its name. An `error.type` already set is never overwritten, and
 * no other attribute and no status message is touched.
 */
export function spanDefaults(): SpanProcessor {
  return {
    // Runs before the span is marked ended, so `setAttribute` still takes.
    onEnding(span: Span) {
      if (
        span.status.code !== SpanStatusCode.ERROR ||
        span.attributes['error.type'] !== undefined
      ) {
        return
      }
      for (const event of span.events) {
        if (event.name !== 'exception') continue
        const type = event.attributes?.['exception.type']
        if (typeof type !== 'string' || type === '') continue
        span.setAttribute('error.type', type)
        return
      }
    },
    onStart() {},
    onEnd() {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }
}
