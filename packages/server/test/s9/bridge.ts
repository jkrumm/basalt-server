/** Spike S9: the two constructions of the Effect tracer, and the route boundary. Never merged. */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { trace, type TracerProvider } from '@opentelemetry/api'
import { Effect, Layer, ManagedRuntime } from 'effect'

/** On the providers `startTelemetry` (or `recordingTelemetry`) registered: no second SDK. */
export const globalTracing = OtelTracer.layerGlobal

/** On a provider the caller owns; nothing is read from or written to the globals' provider. */
export const providerTracing = (provider: TracerProvider) =>
  OtelTracer.layer.pipe(Layer.provide(Layer.succeed(OtelTracer.OtelTracerProvider, provider)))

/** One runtime a process, built outside any request, as a server would build it from its lifecycle. */
export const globalRuntime = () => ManagedRuntime.make(globalTracing)

/** The caller's span, read synchronously where the program is started, becomes the program's parent. */
export const underActiveSpan = <A, E, R>(program: Effect.Effect<A, E, R>) => {
  const active = trace.getActiveSpan()
  return active ? OtelTracer.withSpanContext(program, active.spanContext()) : program
}
