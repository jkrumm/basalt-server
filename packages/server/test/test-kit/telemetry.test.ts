import { afterEach, expect, test } from 'bun:test'

import {
  context,
  logs,
  metrics,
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

test('an error span with an exception event gets error.type first, before a processor of the server', () => {
  const seen: unknown[] = []
  telemetry = recordingTelemetry({
    spanProcessors: [
      {
        onStart() {},
        onEnding: (span) => void seen.push(span.attributes['error.type']),
        onEnd() {},
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  })
  const fail = (name: string, code: SpanStatusCode, error?: Error, set?: string) => {
    const span = tracer.startSpan(name)
    if (set) span.setAttribute('error.type', set)
    if (error) span.recordException(error)
    span.setStatus({ code })
    span.end()
  }
  fail('named', SpanStatusCode.ERROR, new TypeError('bad'))
  fail('coded', SpanStatusCode.ERROR, Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
  fail('kept', SpanStatusCode.ERROR, new TypeError('bad'), '503')
  fail('no-exception', SpanStatusCode.ERROR)
  fail('ok', SpanStatusCode.OK, new TypeError('bad'))
  expect(telemetry.spans.map((span) => span.attributes['error.type'])).toEqual([
    'TypeError',
    'ECONNREFUSED',
    '503',
    undefined,
    undefined,
  ])
  expect(seen).toEqual(['TypeError', 'ECONNREFUSED', '503', undefined, undefined])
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

test('reads a counter and a histogram back with their attributes', async () => {
  const recorded = record()
  const meter = metrics.getMeter('unit')
  const counter = meter.createCounter('jobs.done', { unit: '{job}' })
  counter.add(2, { kind: 'mail' })
  counter.add(3, { kind: 'mail' })
  counter.add(1, { kind: 'sync' })
  meter
    .createHistogram('jobs.duration', { advice: { explicitBucketBoundaries: [10] } })
    .record(4, { kind: 'mail' })
  expect(await recorded.metrics()).toEqual([
    { name: 'jobs.done', unit: '{job}', attributes: { kind: 'mail' }, value: 5, scope: 'unit' },
    { name: 'jobs.done', unit: '{job}', attributes: { kind: 'sync' }, value: 1, scope: 'unit' },
    {
      name: 'jobs.duration',
      unit: '',
      attributes: { kind: 'mail' },
      value: { count: 1, sum: 4, min: 4, max: 4, buckets: { boundaries: [10], counts: [1, 0] } },
      scope: 'unit',
    },
  ])
})

test('metricLabels drops an unlisted attribute and merges the points that then match', async () => {
  telemetry = recordingTelemetry({
    metricLabels: { 'jobs.done': ['kind'], 'jobs.duration': ['kind'], 'jobs.depth': ['kind'] },
  })
  const meter = metrics.getMeter('unit')
  const counter = meter.createCounter('jobs.done')
  counter.add(2, { kind: 'mail', id: 'a' })
  counter.add(3, { kind: 'mail', id: 'b' })
  counter.add(1, { kind: 'sync', id: 'a' })
  const durations = meter.createHistogram('jobs.duration', {
    advice: { explicitBucketBoundaries: [10] },
  })
  durations.record(4, { kind: 'mail', id: 'a' })
  durations.record(20, { kind: 'mail', id: 'b' })
  meter.createCounter('jobs.other').add(1, { id: 'a' })
  meter.createCounter('jobs.other').add(1, { id: 'b' })
  const depth = meter.createGauge('jobs.depth')
  depth.record(7, { kind: 'mail', id: 'a' })
  depth.record(9, { kind: 'mail', id: 'b' })
  expect(await telemetry.metrics()).toEqual([
    { name: 'jobs.done', unit: '', attributes: { kind: 'mail' }, value: 5, scope: 'unit' },
    { name: 'jobs.done', unit: '', attributes: { kind: 'sync' }, value: 1, scope: 'unit' },
    {
      name: 'jobs.duration',
      unit: '',
      attributes: { kind: 'mail' },
      value: { count: 2, sum: 24, min: 4, max: 20, buckets: { boundaries: [10], counts: [1, 1] } },
      scope: 'unit',
    },
    { name: 'jobs.other', unit: '', attributes: { id: 'a' }, value: 1, scope: 'unit' },
    { name: 'jobs.other', unit: '', attributes: { id: 'b' }, value: 1, scope: 'unit' },
    { name: 'jobs.depth', unit: '', attributes: { kind: 'mail' }, value: 9, scope: 'unit' },
  ])
})

test('a kept instrument starts from zero in the next recording', async () => {
  const first = record()
  const meter = metrics.getMeter('kept')
  const counter = meter.createCounter('kept.count')
  const level = meter.createObservableGauge('kept.level')
  const total = meter.createObservableCounter('kept.total')
  let observed = 'first'
  const gauge = (result: Parameters<Parameters<typeof level.addCallback>[0]>[0]) =>
    result.observe(7, { observed })
  const sum = (result: Parameters<Parameters<typeof total.addCallback>[0]>[0]) => result.observe(9)
  level.addCallback(gauge)
  total.addCallback(sum)
  const values = async (recorded: RecordingTelemetry) =>
    (await recorded.metrics())
      .filter((point) => point.scope === 'kept')
      .map((point) => [point.name, point.value, point.attributes])
  try {
    counter.add(5)
    const held = [
      ['kept.count', 5, {}],
      ['kept.level', 7, { observed: 'first' }],
      ['kept.total', 9, {}],
    ]
    expect(await values(first)).toEqual(held)
    expect(await values(first)).toEqual(held)
    first.stop()
    counter.add(100)
    observed = 'second'
    const second = record()
    counter.add(1)
    expect(await values(second)).toEqual([
      ['kept.count', 1, {}],
      ['kept.level', 7, { observed: 'second' }],
      ['kept.total', 9, {}],
    ])
    // A gauge has what its callbacks observe now, as the export does: the set observed before is gone.
    observed = 'third'
    expect(await values(second)).toContainEqual(['kept.level', 7, { observed: 'third' }])
    expect((await values(second)).filter(([name]) => name === 'kept.level')).toHaveLength(1)
  } finally {
    level.removeCallback(gauge)
    total.removeCallback(sum)
  }
})

test('metrics are read before stop, and a failing callback is not swallowed', async () => {
  const recorded = record()
  const crossed = recorded.metrics()
  recorded.stop()
  await expect(crossed).rejects.toThrow('before stop()')
  await expect(recorded.metrics()).rejects.toThrow('before stop()')

  const next = record()
  const broken = metrics.getMeter('broken').createObservableGauge('broken.level')
  const fail = () => {
    throw new Error('pool closed')
  }
  broken.addCallback(fail)
  try {
    await expect(next.metrics()).rejects.toThrow('an observable callback failed')
  } finally {
    broken.removeCallback(fail)
  }
})

test('says so where another meter provider holds the global', async () => {
  metrics.setGlobalMeterProvider(metrics.getMeterProvider())
  try {
    const recorded = record()
    await expect(recorded.metrics()).rejects.toThrow('another meter provider')
    recorded.stop()
  } finally {
    metrics.disable()
  }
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
