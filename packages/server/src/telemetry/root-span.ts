/** A root span on a trace id the caller chose: a trace joins a stored row (a job id) without a parent that never was. */
import type { Span, SpanOptions, Tracer } from '@opentelemetry/api'
import { RandomIdGenerator, type IdGenerator } from '@opentelemetry/sdk-trace'

const random = new RandomIdGenerator()
/** Set only while `startRootSpan` starts its span, which the SDK does synchronously. */
let chosen: string | undefined

/** The providers' id generator: random, except for the span `startRootSpan` is starting. */
export const idGenerator: IdGenerator = {
  generateTraceId() {
    // Taken once: a span a processor starts from inside this one gets its own trace.
    const traceId = chosen ?? random.generateTraceId()
    chosen = undefined
    return traceId
  },
  generateSpanId: () => random.generateSpanId(),
}

export type RootSpanOptions = Omit<SpanOptions, 'root'> & {
  /** 32 lowercase hex characters, not all zero: a UUID without its dashes is one */
  readonly traceId: string
}

/**
 * Starts a span with no parent on the trace `traceId`, whatever span is active. The caller ends it, and makes it
 * active with `context.with(trace.setSpan(context.active(), span), run)`.
 */
export function startRootSpan(tracer: Tracer, name: string, options: RootSpanOptions): Span {
  const { traceId, ...spanOptions } = options
  if (!/^(?!0{32})[0-9a-f]{32}$/.test(traceId)) {
    throw new Error('telemetry: traceId must be 32 lowercase hex characters, not all zero')
  }
  chosen = traceId
  try {
    return tracer.startSpan(name, { ...spanOptions, root: true })
  } finally {
    chosen = undefined
  }
}
