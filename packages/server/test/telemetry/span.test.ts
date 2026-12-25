import { afterEach, beforeEach, expect, test } from 'bun:test'

import { SpanKind, SpanStatusCode, trace, withSpan } from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/telemetry.ts'

let recording: RecordingTelemetry

beforeEach(() => {
  recording = recordingTelemetry()
})

afterEach(() => recording.stop())

test('resolves what the work returns and ends the span, with its kind and attributes', async () => {
  const options = { kind: SpanKind.CLIENT, attributes: { 'peer.service': 'example' } }
  const result = await withSpan('call', options, async (span) => {
    await Bun.sleep(1)
    expect(trace.getActiveSpan()).toBe(span)
    return 'done'
  })
  expect(result).toBe('done')
  expect(recording.spans).toMatchObject([
    { name: 'call', ...options, status: { code: SpanStatusCode.UNSET }, scope: 'basalt-server' },
  ])
})

test('records a throw on the span without a status message and rethrows it', async () => {
  const thrown = new TypeError('refused example-token')
  const failing = withSpan('call', {}, () => {
    throw thrown
  })
  await expect(failing).rejects.toBe(thrown)
  const [span] = recording.spans
  expect(span?.status).toEqual({ code: SpanStatusCode.ERROR })
  expect(span?.attributes).toEqual({ 'error.type': 'TypeError' })
  expect(span?.events).toMatchObject([
    { name: 'exception', attributes: { 'exception.message': 'refused example-token' } },
  ])
})

test('with recordException false, records no exception event and keeps error.type and the error status', async () => {
  const thrown = new TypeError('refused example-token')
  const failing = withSpan('call', { recordException: false }, () => {
    throw thrown
  })
  await expect(failing).rejects.toBe(thrown)
  const [span] = recording.spans
  expect(span?.status).toEqual({ code: SpanStatusCode.ERROR })
  expect(span?.attributes).toEqual({ 'error.type': 'TypeError' })
  expect(span?.events).toEqual([])
})

test.each([
  ['a subclass that sets no name', new (class StoreError extends Error {})(), 'StoreError'],
  ['a DOMException', new DOMException('slow', 'TimeoutError'), 'TimeoutError'],
])('records %s as error.type', async (_name, thrown, type) => {
  await expect(withSpan('call', {}, () => Promise.reject(thrown))).rejects.toBe(thrown)
  expect(recording.spans[0]?.attributes).toEqual({ 'error.type': type })
})

test('rethrows a value that is no Error as it is', async () => {
  const failing = withSpan('call', {}, () => Promise.reject('refused'))
  await expect(failing).rejects.toBe('refused')
  expect(recording.spans[0]?.attributes).toEqual({ 'error.type': '_OTHER' })
})

test('nests under the active span', async () => {
  await withSpan('outer', {}, () => withSpan('inner', {}, () => {}))
  const [inner, outer] = recording.spans
  expect([inner?.name, outer?.name]).toEqual(['inner', 'outer'])
  expect(inner?.parentSpanId).toBe(outer?.spanId)
  expect(inner?.traceId).toBe(outer?.traceId as string)
})
