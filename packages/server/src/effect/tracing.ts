/** Effect spans go to the OpenTelemetry provider `startTelemetry` registered: one exporter, no second pipeline. */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'

/**
 * Provide it to the runtime's layer: `Effect.withSpan` and the SQL and HTTP client spans nest under the request span
 * `requestSpan` started, and reach the same collector as the rest of the process's signals.
 */
export const tracingLayer = OtelTracer.layerGlobal
