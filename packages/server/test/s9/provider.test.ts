/** S9 (d): the construction on a caller's tracer provider, the audio runner's shape (agw owns its provider). */
import { expect, test } from 'bun:test'
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { Effect, ManagedRuntime } from 'effect'
import { recordingTelemetry } from '../../src/test-kit/index.ts'
import { providerTracing } from './bridge.ts'

const own = () => {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  return { exporter, provider }
}

const nested = Effect.void.pipe(Effect.withSpan('ffmpeg'), Effect.withSpan('cut'))

test('no globals: a caller span is the parent when it is passed in', async () => {
  const { exporter, provider } = own()
  const step = provider.getTracer('caller').startSpan('step')
  const runtime = ManagedRuntime.make(providerTracing(provider))
  await runtime.runPromise(OtelTracer.withSpanContext(nested, step.spanContext()))
  step.end()
  const spans = exporter.getFinishedSpans()
  expect(spans.map((span) => span.name)).toEqual(['ffmpeg', 'cut', 'step'])
  expect(new Set(spans.map((span) => span.spanContext().traceId))).toEqual(
    new Set([step.spanContext().traceId]),
  )
  expect(spans[1]!.parentSpanContext?.spanId).toBe(step.spanContext().spanId)
  expect(spans[0]!.parentSpanContext?.spanId).toBe(spans[1]!.spanContext().spanId)
  await runtime.dispose()
  await provider.shutdown()
})

test('beside registered globals: spans go to the caller provider only, and dispose leaves it open', async () => {
  const global = recordingTelemetry()
  const { exporter, provider } = own()
  const runtime = ManagedRuntime.make(providerTracing(provider))
  await runtime.runPromise(nested)
  await runtime.dispose()
  provider.getTracer('caller').startSpan('after-dispose').end()
  global.stop()
  expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
    'ffmpeg',
    'cut',
    'after-dispose',
  ])
  expect(global.spans).toEqual([])
  await provider.shutdown()
})
