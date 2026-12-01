import { afterEach, expect, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { context, logs, propagation, trace } from '@opentelemetry/api'

import { startTelemetry, type Telemetry, type TelemetryOptions } from '../../src/telemetry/index.ts'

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
