/**
 * `basalt-server/effect/tracing`: Effect's spans and logs through the OpenTelemetry bridge, on the SDK that is already
 * there: no second exporter or pipeline. The bridge is tagged unstable, so its pin in `versions.json` is exact.
 */
import * as OtelLogger from '@effect/opentelemetry/OtelLogger'
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { context, logs, ROOT_CONTEXT, trace, type TracerProvider } from '@opentelemetry/api'
import type { LoggerProvider } from '@opentelemetry/sdk-logs'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Tracer from 'effect/Tracer'

/**
 * Provide it to the runtime's layer: `Effect.withSpan` and the SQL and HTTP client spans nest under the request span
 * `requestSpan` started, and reach the same collector as the rest of the process's signals.
 */
export const tracingLayer = OtelTracer.layerGlobal

/**
 * `Effect.log` also leaves as a log record of the provider `startTelemetry` registered, with the trace and span id of
 * the span it was written in. It adds to the loggers beneath it, so the console keeps its lines. Build it after
 * `startTelemetry`: it reads the global provider once, as the layer is built.
 */
export const loggingLayer = OtelLogger.layer({ mergeWithExisting: true }).pipe(
  Layer.provide(
    Layer.sync(
      OtelLogger.OtelLoggerProvider,
      // The bridge types its provider as the SDK's class, the global is the API's interface; it calls `getLogger` only.
      () => logs.getLoggerProvider() as unknown as LoggerProvider,
    ),
  ),
)

/**
 * Effect spans on a tracer provider the caller owns. No global tracer provider and no span of the ambient context is
 * read, and nothing is left in either: a span's parent is the Effect span
 * around it or the one passed in (`OtelTracer.withSpanContext`, `underActiveSpan`), never the ambient context's, and
 * the dispose leaves the provider open for its owner to shut down.
 */
export const providerTracingLayer = (provider: TracerProvider) =>
  Layer.effect(
    Tracer.Tracer,
    Effect.map(OtelTracer.make, (bridge) =>
      // The bridge parents a span without one to the ambient context's, which belongs to the global provider. Its
      // `context` hook, left out here, would write Effect's span into that context.
      Tracer.make({ span: (options) => context.with(ROOT_CONTEXT, () => bridge.span(options)) }),
    ),
  ).pipe(
    Layer.provide(OtelTracer.layerTracer),
    Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, provider)),
  )

/**
 * The span active where this is called, as the program's parent. Call it where the route starts the program, as in
 * `run(underActiveSpan(program), request)`: the parent then does not rest on the ambient context following Effect's
 * fibers. With no active span the program is returned as it is.
 */
export const underActiveSpan = <A, E, R>(
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const active = trace.getActiveSpan()?.spanContext()
  return active && trace.isSpanContextValid(active)
    ? OtelTracer.withSpanContext(program, active)
    : program
}
