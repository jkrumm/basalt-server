import { SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { expect, test } from 'bun:test'

import { spanDefaults } from '../../src/telemetry/span-defaults.ts'

async function ended(
  setup: (span: ReturnType<ReturnType<TracerProvider['getTracer']>['startSpan']>) => void,
) {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({
    spanProcessors: [spanDefaults(), new SimpleSpanProcessor({ exporter })],
  })
  const span = provider.getTracer('test').startSpan('work')
  setup(span)
  span.end()
  await provider.forceFlush()
  const [finished] = exporter.getFinishedSpans()
  await provider.shutdown()
  return finished
}

test('an error span takes error.type from the first exception event that has a type', async () => {
  const span = await ended((work) => {
    work.addEvent('exception', { 'exception.message': 'no type here' })
    work.addEvent('exception', { 'exception.type': '' })
    work.recordException(new TypeError('first'))
    work.recordException(new RangeError('second'))
    work.setStatus({ code: SpanStatusCode.ERROR, message: 'kept as it is' })
  })
  expect(span?.attributes['error.type']).toBe('TypeError')
  expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'kept as it is' })
})

test('a code the SDK took as exception.type is copied as it is', async () => {
  const span = await ended((work) => {
    work.recordException(Object.assign(new Error('refused'), { code: '23505' }))
    work.setStatus({ code: SpanStatusCode.ERROR })
  })
  expect(span?.attributes['error.type']).toBe('23505')
})

test('an error.type that is set, an error without an exception and an OK span with one stay as they are', async () => {
  const set = await ended((work) => {
    work.setAttribute('error.type', '503')
    work.recordException(new TypeError('bad'))
    work.setStatus({ code: SpanStatusCode.ERROR })
  })
  const bare = await ended((work) => work.setStatus({ code: SpanStatusCode.ERROR }))
  const ok = await ended((work) => {
    work.recordException(new TypeError('bad'))
    work.setStatus({ code: SpanStatusCode.OK })
  })
  expect(set?.attributes['error.type']).toBe('503')
  expect(bare?.attributes).toEqual({})
  expect(ok?.attributes).toEqual({})
})
