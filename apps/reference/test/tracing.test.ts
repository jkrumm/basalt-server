/**
 * Effect on a provider the caller holds, as a step runner holds one: the span around the call is no parent unless it is
 * passed in, and a log line inside joins the trace.
 */
import { loggingLayer, providerTracingLayer, underActiveSpan } from 'basalt-server/effect/tracing'
import { trace } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'

test('only a span passed in is the parent, and the log record carries its trace', async () => {
  const telemetry = recordingTelemetry()
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(providerTracingLayer(trace.getTracerProvider()), loggingLayer),
  )
  try {
    const cut = (name: string) => Effect.log(name).pipe(Effect.withSpan(name))
    await trace.getTracer('example-runner').startActiveSpan('step', async (step) => {
      await runtime.runPromise(cut('apart'))
      await runtime.runPromise(underActiveSpan(cut('under')))
      step.end()
    })

    const spans = new Map(telemetry.spans.map((span) => [span.name, span]))
    expect(spans.get('apart')?.parentSpanId).toBeUndefined()
    expect(spans.get('under')?.parentSpanId).toBe(spans.get('step')?.spanId)
    expect(telemetry.logs.map((record) => record.traceId)).toEqual([
      spans.get('apart')?.traceId,
      spans.get('step')?.traceId,
    ])
  } finally {
    await runtime.dispose()
    telemetry.stop()
  }
})
