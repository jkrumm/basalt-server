/** Spike S9: the two constructions of the Effect tracer, and the route boundary. Never merged. */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import * as OtelLogger from '@effect/opentelemetry/OtelLogger'
import { logs, trace, type TracerProvider } from '@opentelemetry/api'
import type { LoggerProvider } from '@opentelemetry/sdk-logs'
import { Effect, Layer, ManagedRuntime } from 'effect'

/** On the providers `startTelemetry` (or `recordingTelemetry`) registered: no second SDK. */
export const globalTracing = OtelTracer.layerGlobal

/** On a provider the caller owns; nothing is read from or written to the globals' provider. */
export const providerTracing = (provider: TracerProvider) =>
  OtelTracer.layer.pipe(Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, provider)))

/**
 * Effect's logger on the global logger provider. The bridge types its provider as the SDK class, the global is the
 * API interface: the one cast of the construction. `mergeWithExisting: false` keeps the console logger off.
 */
export const globalLogging = OtelLogger.layer({ mergeWithExisting: false }).pipe(
  Layer.provide(
    Layer.sync(
      OtelLogger.OtelLoggerProvider,
      () => logs.getLoggerProvider() as unknown as LoggerProvider,
    ),
  ),
)

/** One runtime a process, built outside any request, as a server would build it from its lifecycle. */
export const globalRuntime = () => ManagedRuntime.make(Layer.mergeAll(globalTracing, globalLogging))

/** The caller's span, read synchronously where the program is started, becomes the program's parent. */
export const underActiveSpan = <A, E, R>(program: Effect.Effect<A, E, R>) => {
  const active = trace.getActiveSpan()
  return active ? OtelTracer.withSpanContext(program, active.spanContext()) : program
}
