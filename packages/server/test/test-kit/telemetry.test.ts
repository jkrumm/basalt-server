import { afterEach, expect, test } from 'bun:test'

import {
  context,
  logs,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  startRootSpan,
  startTelemetry,
  trace,
} from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/index.ts'

const TRACE_ID = '0189d4f12a3b4c5d8e9fa0b1c2d3e4f5'

// Taken once, as a module's top level would: every recording has to see what they emit.
const tracer = trace.getTracer('unit')
const logger = logs.getLogger('unit')

let telemetry: RecordingTelemetry | undefined
const record = () => (telemetry = recordingTelemetry())
afterEach(() => telemetry?.stop())

test('records a span and the log emitted inside it, as plain data', async () => {
  const recorded = record()
  await tracer.startActiveSpan(
    'outer',
    { kind: SpanKind.CLIENT, attributes: { 'a.key': 'value' } },
    async (span) => {
      await Bun.sleep(1)
      logger.emit({ severityNumber: SeverityNumber.WARN, body: 'inside', attributes: { n: 1 } })
      span.addEvent('step')
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'TypeError' })
      span.end()
    },
  )
  const [span] = recorded.spans
  expect(span).toEqual({
    name: 'outer',
    kind: SpanKind.CLIENT,
    traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
    parentSpanId: undefined,
    attributes: { 'a.key': 'value' },
    status: { code: SpanStatusCode.ERROR, message: 'TypeError' },
    events: [{ name: 'step', attributes: {} }],
    startTime: expect.any(Array),
    endTime: expect.any(Array),
    scope: 'unit',
  })
  expect(recorded.logs).toEqual([
    {
      body: 'inside',
      severityNumber: SeverityNumber.WARN,
      severityText: undefined,
      attributes: { n: 1 },
      traceId: span?.traceId,
      spanId: span?.spanId,
      scope: 'unit',
    },
  ])
})

test('a recorded span carries its start and end, so a test can assert its duration', async () => {
  const recorded = record()
  const timed = tracer.startSpan('timed')
  await Bun.sleep(25)
  timed.end()
  const [span] = recorded.spans
  const [startSeconds = 0, startNanos = 0] = span?.startTime ?? []
  const [endSeconds = 0, endNanos = 0] = span?.endTime ?? []
  const durationMs = (endSeconds - startSeconds) * 1e3 + (endNanos - startNanos) / 1e6
  expect(durationMs).toBeGreaterThanOrEqual(20)
  expect(durationMs).toBeLessThan(5000)
})

test('a root span takes the chosen trace id and no parent, even inside another span', () => {
  const recorded = record()
  tracer.startActiveSpan('outer', (outer) => {
    const root = startRootSpan(tracer, 'job', { traceId: TRACE_ID, kind: SpanKind.CONSUMER })
    context.with(trace.setSpan(context.active(), root), () => tracer.startSpan('child').end())
    root.end()
    tracer.startSpan('sibling').end()
    outer.end()
  })
  const spans = Object.fromEntries(recorded.spans.map((span) => [span.name, span]))
  expect(spans['job']).toMatchObject({
    traceId: TRACE_ID,
    parentSpanId: undefined,
    kind: SpanKind.CONSUMER,
  })
  expect(spans['child']).toMatchObject({ traceId: TRACE_ID, parentSpanId: spans['job']?.spanId })
  expect(spans['sibling']?.traceId).toBe(spans['outer']?.traceId ?? '')
  expect(spans['outer']?.traceId).not.toBe(TRACE_ID)
})

test('refuses a trace id the protocol has no room for, recording or not', () => {
  for (const traceId of ['', 'job-17', '0'.repeat(32), TRACE_ID.toUpperCase(), `${TRACE_ID}0`]) {
    expect(() => startRootSpan(tracer, 'job', { traceId })).toThrow('telemetry: traceId')
  }
})

test('each recording starts empty and keeps what it held after stop', () => {
  const first = record()
  tracer.startSpan('first').end()
  logger.emit({ body: 'first' })
  first.stop()
  first.stop()
  tracer.startSpan('between').end()
  const second = record()
  tracer.startSpan('second').end()
  logger.emit({ body: 'second' })
  expect(first.spans.map((span) => span.name)).toEqual(['first'])
  expect(first.logs.map((log) => log.body)).toEqual(['first'])
  expect(second.spans.map((span) => span.name)).toEqual(['second'])
  expect(second.logs.map((log) => log.body)).toEqual(['second'])
})

test('one recording at a time', () => {
  record()
  expect(() => recordingTelemetry()).toThrow('stop() the recording under way first')
})

test('runs processors for this recording, including on spans from a cached tracer', () => {
  telemetry = recordingTelemetry({
    spanProcessors: [
      {
        onStart(span) {
          span.setAttribute('example', 'original')
        },
        onEnding(span) {
          span.addEvent('ending')
        },
        onEnd(span) {
          expect(span.attributes['example']).toBe('original')
          span.attributes['example'] = 'scrubbed'
        },
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  })
  tracer.startSpan('processed').end()
  expect(telemetry.spans[0]).toMatchObject({
    attributes: { example: 'scrubbed' },
    events: [{ name: 'ending' }],
  })
  const unfinished = tracer.startSpan('unfinished')
  telemetry.stop()
  const next = record()
  unfinished.end()
  tracer.startSpan('unprocessed').end()
  expect(next.spans).toMatchObject([{ name: 'unprocessed', attributes: {}, events: [] }])
})

test('runs log record processors for this recording only, including on a cached logger', () => {
  telemetry = recordingTelemetry({
    logRecordProcessors: [
      {
        onEmit: (record) => void record.setBody('scrubbed'),
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  })
  logger.emit({ body: 'original' })
  expect(telemetry.logs.map((log) => log.body)).toEqual(['scrubbed'])
  telemetry.stop()
  const next = record()
  logger.emit({ body: 'kept' })
  expect(next.logs.map((log) => log.body)).toEqual(['kept'])
})

test('refuses to record beside a registered startTelemetry', async () => {
  const started = startTelemetry({
    serviceName: 'example-server',
    namespace: 'example',
    appEnv: 'dev',
    hostName: '',
    endpoint: 'http://127.0.0.1:1',
  })
  try {
    expect(() => recordingTelemetry()).toThrow('already registered')
  } finally {
    await started.shutdown()
  }
})
