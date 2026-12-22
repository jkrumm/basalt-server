import { afterEach, expect, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { recordingTelemetry } from '../../src/test-kit/telemetry.ts'
import { until } from '../../src/test-kit/until.ts'
import { observeEventLoopLag } from '../../src/telemetry/event-loop.ts'
import {
  context,
  dropLogErrorMessages,
  logs,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  startRootSpan,
  startTelemetry,
  trace,
  type AttributeValue,
  type LogRecordProcessor,
  type SpanProcessor,
  type Telemetry,
  type TelemetryOptions,
} from '../../src/telemetry/index.ts'

const resource = {
  serviceName: 'example-server',
  namespace: 'example',
  appEnv: 'dev',
  hostName: 'example-host',
}

const servers: Bun.Server<undefined>[] = []
let telemetry: Telemetry | undefined

afterEach(async () => {
  await telemetry?.shutdown()
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

/** An OTLP receiver on a free port; `answer` decides what an export gets back. */
function receiver(answer: () => Response | Promise<Response>) {
  const seen: { path: string; key: string | null }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      seen.push({ path: new URL(request.url).pathname, key: request.headers.get('x-key') })
      return answer()
    },
  })
  servers.push(server)
  return { seen, endpoint: server.url.href }
}

function start(options: Partial<TelemetryOptions>) {
  telemetry = startTelemetry({ ...resource, ...options })
  return telemetry
}

function emit() {
  trace.getTracer('test').startSpan('work').end()
  logs.getLogger('test').emit({ body: 'working' })
}

test('shutdown sends all three signals, with the headers, and may be called twice', async () => {
  const { seen, endpoint } = receiver(() => new Response())
  const started = start({ endpoint, headers: { 'x-key': 'example' } })
  emit()
  await Promise.all([started.shutdown(), started.shutdown()])
  expect(seen.map((request) => request.path).toSorted()).toEqual([
    '/v1/logs',
    '/v1/metrics',
    '/v1/traces',
  ])
  expect(new Set(seen.map((request) => request.key))).toEqual(new Set(['example']))
})

test("a server's own span, metric and log leave through what the package exports", async () => {
  // Taken before the start, as a module's top level would.
  const tracer = trace.getTracer('server')
  const logger = logs.getLogger('server')
  const tooEarly = metrics.getMeter('server').createCounter('server.too_early')
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    // Protobuf carries its strings as they are, so the names can be read from the bytes.
    async fetch(request) {
      bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  const started = start({ endpoint: server.url.href })
  const span = tracer.startSpan('server.span', { kind: SpanKind.SERVER })
  span.setStatus({ code: SpanStatusCode.ERROR })
  span.end()
  logger.emit({ severityNumber: SeverityNumber.WARN, body: 'server.log' })
  metrics.getMeter('server').createCounter('server.count').add(1)
  tooEarly.add(1)
  await started.shutdown()
  const sent = bodies.join()
  for (const name of ['server.span', 'server.log', 'server.count']) expect(sent).toContain(name)
  expect(sent).not.toContain('server.too_early')
})

test('span processors run in order before OTLP export', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/traces') bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  const attribute: AttributeValue = 'original-attribute'
  const scrub: SpanProcessor = {
    onStart(span) {
      span.setAttribute('example', attribute)
    },
    onEnd(span) {
      expect(span.attributes['example']).toBe(attribute)
      span.attributes['example'] = 'scrubbed-attribute'
      span.events.splice(0, 1)
      span.status.message = 'scrubbed-status'
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }
  const started = start({
    endpoint: server.url.href,
    spanProcessors: [
      scrub,
      {
        ...scrub,
        onStart() {},
        onEnd(span) {
          span.attributes['example'] = `${String(span.attributes['example'])}-second`
        },
      },
    ],
  })
  const span = trace.getTracer('test').startSpan('processed', {}, ROOT_CONTEXT)
  span.addEvent('original-event')
  span.addEvent('kept-event')
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'original-status' })
  span.end()
  await started.shutdown()
  const sent = bodies.join()
  for (const value of ['scrubbed-attribute-second', 'kept-event', 'scrubbed-status']) {
    expect(sent).toContain(value)
  }
  expect(sent).not.toContain('original-')
})

test('an error span leaves with error.type from its exception, which a processor of the server already sees', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/traces') bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  const seen: unknown[] = []
  const started = start({
    endpoint: server.url.href,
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
  const span = trace.getTracer('test').startSpan('failing', {}, ROOT_CONTEXT)
  span.recordException(new RangeError('out of range'))
  span.setStatus({ code: SpanStatusCode.ERROR })
  span.end()
  await started.shutdown()
  expect(seen).toEqual(['RangeError'])
  expect(bodies.join()).toContain('error.type')
})

test('log record processors scrub bodies and attributes before OTLP export, in order', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/logs') bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  const scrub: LogRecordProcessor = {
    onEmit(record) {
      if (typeof record.body === 'string') {
        record.setBody(record.body.replace('example-token', '[redacted]'))
      }
      record.setAttribute('auth', '[redacted]')
      delete record.attributes['exception.stacktrace']
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }
  const started = start({
    endpoint: server.url.href,
    logRecordProcessors: [
      scrub,
      { ...scrub, onEmit: (record) => void record.setBody(`${String(record.body)} second`) },
    ],
  })
  logs.getLogger('test').emit({
    body: 'sent with example-token',
    attributes: { auth: 'example-token' },
    exception: new Error('refused'),
  })
  await started.shutdown()
  const sent = bodies.join()
  expect(sent).toContain('sent with [redacted] second')
  expect(sent).toContain('refused')
  expect(sent).not.toContain('example-token')
  expect(sent).not.toContain('exception.stacktrace')
})

test.each([
  [
    'frames only, as the lifecycle records them',
    '    at run (/app/a.ts:1:2)',
    '    at run (/app/a.ts:1:2)',
  ],
  [
    "Bun's frame forms",
    'Error: m\n    at /a.ts:1:2\n    at async b (file:///b.ts:3:4) {\n    at native\n    at moduleEvaluation (native:1:11)\n}',
    '    at /a.ts:1:2\n    at async b (file:///b.ts:3:4)\n    at native\n    at moduleEvaluation (native:1:11)',
  ],
  ['no frame at all', 'Error: m', undefined],
])('dropLogErrorMessages keeps the frames: %s', async (_, stack, kept) => {
  const recorded = recordingTelemetry({ logRecordProcessors: [dropLogErrorMessages] })
  logs.getLogger('test').emit({
    body: 'failed',
    attributes: { 'exception.message': 'm', 'exception.stacktrace': stack },
  })
  recorded.stop()
  await dropLogErrorMessages.forceFlush()
  await dropLogErrorMessages.shutdown()
  expect(recorded.logs.map((record) => record.attributes)).toEqual([
    kept === undefined ? {} : { 'exception.stacktrace': kept },
  ])
})

test('metricLabels exports only the listed attributes of its instrument', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  const started = start({ endpoint: server.url.href, metricLabels: { 'a.count': ['build'] } })
  const counter = metrics.getMeter('test').createCounter('a.count')
  counter.add(1, { build: '1', room: 'x' })
  counter.add(1, { room: 'y' })
  await started.shutdown()
  const sent = bodies.join()
  expect(sent).toContain('a.count')
  expect(sent).toContain('build')
  expect(sent).not.toContain('room')
})

test('an observable gauge exports only the series observed in the current collection', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/metrics') bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  start({ endpoint: server.url.href, metricIntervalMs: 100 })
  let collection = 0
  const meter = metrics.getMeter('test')
  meter.createCounter('queue.total').add(1)
  meter.createHistogram('queue.latency').record(1)
  meter.createObservableGauge('queue.waiting').addCallback((gauge) => {
    collection += 1
    if (collection <= 3) gauge.observe(collection, { reason: `reason-${collection}` })
  })
  await until(() => bodies.length >= 4, 'four metric exports')
  expect(bodies[2]).toContain('reason-3')
  expect(bodies[2]).not.toContain('reason-1')
  expect(bodies[2]).not.toContain('reason-2')
  // A counter and a histogram leave as changes: once, then nothing until they count again.
  expect(bodies[0]).toContain('queue.total')
  expect(bodies[0]).toContain('queue.latency')
  expect(bodies[2]).not.toContain('queue.total')
  expect(bodies[2]).not.toContain('queue.latency')
  expect(bodies[3]).not.toContain('queue.waiting')
})

test('process.memory.usage leaves as an up-down counter of bytes without attributes', async () => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/metrics') bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  await start({ endpoint: server.url.href }).shutdown()
  const sent = bodies.join()
  expect(sent).toContain('process.memory.usage')
  expect(sent).toContain('By')
})

test('the event-loop lag gauge reports a stall once', async () => {
  const recording = recordingTelemetry()
  const stop = observeEventLoopLag(metrics.getMeter('basalt-server'))
  const lag = async () =>
    (await recording.metrics()).find((point) => point.name === 'basalt.event_loop.lag')?.value
  try {
    // The sample is due after 1 s: blocked for 1.3 s, it fires at least 300 ms late.
    const until = performance.now() + 1300
    while (performance.now() < until);
    await Bun.sleep(10)
    expect(await lag()).toBeGreaterThanOrEqual(200)
    expect(await lag()).toBeLessThan(200)
  } finally {
    stop()
    recording.stop()
  }
})

test.each([true, false])('eventLoopLag: %p decides the gauge and its timer', async (on) => {
  const bodies: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      bodies.push(await request.text())
      return new Response()
    },
  })
  servers.push(server)
  using set = spyOn(globalThis, 'setInterval')
  using cleared = spyOn(globalThis, 'clearInterval')
  const started = start({ endpoint: server.url.href, eventLoopLag: on })
  // The export interval is a minute, so a timer of 1 s is the sampler's.
  const samplers = set.mock.calls.flatMap(([, ms], call) =>
    ms === 1000 ? [set.mock.results[call]?.value] : [],
  )
  await started.shutdown()
  expect(samplers).toHaveLength(on ? 1 : 0)
  for (const timer of samplers) expect(cleared).toHaveBeenCalledWith(timer)
  expect(bodies.join().includes('basalt.event_loop.lag')).toBe(on)
})

test('a refused export writes one line a signal to stderr and quotes nothing', async () => {
  using stderr = spyOn(console, 'error').mockImplementation(() => {})
  const { endpoint } = receiver(() => new Response('bad key example', { status: 401 }))
  const started = start({ endpoint, headers: { 'x-key': 'example' } })
  emit()
  await started.shutdown()
  expect(stderr.mock.calls.map(([line]) => String(line)).toSorted()).toEqual([
    'telemetry: logs export failed: HTTP 401',
    'telemetry: metrics export failed: HTTP 401',
    'telemetry: traces export failed: HTTP 401',
  ])
})

test.each(['traces', 'metrics'])(
  'a refused %s export leaves as a warning on the log signal that quotes nothing',
  async (signal) => {
    using stderr = spyOn(console, 'error').mockImplementation(() => {})
    const bodies: string[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === `/v1/${signal}`) return new Response('collector-answer', { status: 400 })
        if (pathname === '/v1/logs') bodies.push(await request.text())
        return new Response()
      },
    })
    servers.push(server)
    const started = start({ endpoint: server.url.href, headers: { 'x-key': 'header-value' } })
    trace.getTracer('test').startSpan('work').end()
    // The failure happens inside this flush.
    await started.shutdown()
    expect(stderr).toHaveBeenCalledWith(`telemetry: ${signal} export failed: HTTP 400`)
    const sent = bodies.join()
    expect(sent).toContain(`telemetry: ${signal} export failed`)
    expect(sent).toContain('basalt.telemetry.signal')
    expect(sent).toContain('error.type')
    expect(sent).toContain('400')
    for (const secret of ['collector-answer', 'header-value', server.url.host, 'Bad Request']) {
      expect(sent).not.toContain(secret)
    }
  },
)

test('a refused log export stays on stderr', async () => {
  using stderr = spyOn(console, 'error').mockImplementation(() => {})
  const { seen, endpoint } = receiver(() => new Response(null, { status: 400 }))
  const started = start({ endpoint, eventLoopLag: false })
  logs.getLogger('test').emit({ body: 'working' })
  await started.shutdown()
  // The server's record, then the warning for the refused metric export: the log signal refuses both.
  expect(seen.filter((request) => request.path === '/v1/logs')).toHaveLength(2)
  expect(stderr).toHaveBeenCalledWith('telemetry: logs export failed: HTTP 400')
})

test('a root span leaves on the trace id the caller chose', async () => {
  const { endpoint } = receiver(() => new Response())
  start({ endpoint })
  const traceId = '0189d4f12a3b4c5d8e9fa0b1c2d3e4f5'
  const span = startRootSpan(trace.getTracer('test'), 'job', { traceId })
  expect(span.isRecording()).toBe(true)
  expect(span.spanContext().traceId).toBe(traceId)
  span.end()
})

test('a span stays active across an await and leaves as a W3C traceparent', async () => {
  const { endpoint } = receiver(() => new Response())
  start({ endpoint })
  await trace.getTracer('test').startActiveSpan('outer', async (span) => {
    await Bun.sleep(1)
    expect(trace.getActiveSpan()).toBe(span)
    const carrier: Record<string, string> = {}
    propagation.inject(context.active(), carrier)
    const { traceId, spanId } = span.spanContext()
    expect(carrier['traceparent']).toBe(`00-${traceId}-${spanId}-01`)
    span.end()
  })
})

test('shutdown resolves in time against an exporter that never answers', async () => {
  using stderr = spyOn(console, 'error').mockImplementation(() => {})
  const { seen, endpoint } = receiver(() => new Promise<Response>(() => {}))
  const started = start({ endpoint })
  emit()
  const from = performance.now()
  await started.shutdown()
  expect(performance.now() - from).toBeLessThan(2500)
  expect(seen.length).toBeGreaterThan(0)
  expect(stderr).toHaveBeenCalledWith(
    'telemetry: shutdown gave up after 1500 ms, unsent data may be lost',
  )
}, 10_000)

test('without an endpoint nothing is registered and shutdown resolves', async () => {
  const started = start({ endpoint: '' })
  expect(trace.getTracer('test').startSpan('work').isRecording()).toBe(false)
  await started.shutdown()
})

test('without an endpoint a prod resource without a commit sha still starts', async () => {
  const started = start({ endpoint: undefined, appEnv: 'prod', gitSha: 'local' })
  expect(trace.getTracer('test').startSpan('work').isRecording()).toBe(false)
  await started.shutdown()
})

test('with an endpoint a prod resource without a commit sha throws naming GIT_SHA', () => {
  expect(() => start({ endpoint: 'http://127.0.0.1:1', appEnv: 'prod', gitSha: 'local' })).toThrow(
    'GIT_SHA',
  )
})

test('without an endpoint nothing is sent and the process exits without shutdown', async () => {
  const { seen, endpoint } = receiver(() => new Response())
  const child = Bun.spawn(
    [process.execPath, fileURLToPath(new URL('./no-endpoint.ts', import.meta.url))],
    // The SDK would read this one if anything were built.
    { env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, stdout: 'pipe', stderr: 'pipe' },
  )
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  clearTimeout(timer)
  expect([code, stdout]).toEqual([0, 'done\n'])
  expect(seen).toEqual([])
}, 10_000)
