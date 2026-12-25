import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type TextMapPropagator,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { isTracingSuppressed, W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace'
import { Elysia, ParseError, status, t } from 'elysia'
import { bearer, parseTokens, requestSpan, sseResponse } from '../../src/elysia/index.ts'
import { until } from '../../src/test-kit/index.ts'

const exporter = new InMemorySpanExporter()
const tracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
}).getTracer('test')
const token = 'a'.repeat(32)

beforeAll(() => {
  context.disable()
  propagation.disable()
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
})
afterAll(() => {
  context.disable()
  propagation.disable()
})
afterEach(async () => {
  exporter.reset()
  for (const stop of stops.splice(0)) await stop()
})

const stops: (() => unknown)[] = []
const servers = () => exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER)

/** The app on a real listener: `wrap` runs around the fetch handler of the server. */
function serve() {
  const gate = Promise.withResolvers<void>()
  const app = new Elysia()
    .use(requestSpan({ tracer, ignorePaths: ['/health'] }))
    .use(bearer({ tokens: parseTokens(`ci:${token}`), publicPaths: ['/health'] }))
    .get('/health', () => 'ok')
    .get('/notes', () => 'notes')
    .get('/notes/:id', ({ params }) => {
      // A child span in the handler: it keeps its request's trace.
      return tracer.startActiveSpan(
        'handler',
        { attributes: { 'test.value': params.id } },
        async (span) => {
          await Bun.sleep(Math.random() * 10)
          span.end()
          return params.id
        },
      )
    })
    .get('/boom', () => {
      throw new Error('error-secret')
    })
    .get('/unavailable', () => status(503, 'down'))
    .get('/slow', async () => {
      await gate.promise
      return 'late'
    })
    .get('/events', ({ request }) =>
      sseResponse(
        async function* () {
          yield { data: 'one' }
          await Bun.sleep(60)
          yield { data: 'two' }
        },
        { signal: request.signal, heartbeatMs: 0 },
      ),
    )
    .get('/endless', ({ request }) =>
      sseResponse(
        async function* (signal) {
          yield { data: 'one' }
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        },
        { signal: request.signal, heartbeatMs: 0 },
      ),
    )
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(
    () => app.stop(true),
    () => gate.resolve(),
  )
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
    return fetch(new URL(path, server.url), { ...init, headers })
  }
  return { call, gate }
}

const everything = (span: ReadableSpan) =>
  JSON.stringify([span.name, span.attributes, span.events, span.links, span.status])

test.each([
  ['a static route', '/notes', 200, 'GET /notes', '/notes'],
  ['a dynamic route', '/notes/abc', 200, 'GET /notes/:id', '/notes/:id'],
  ['an unknown path', '/nothing/private-value', 404, 'GET', undefined],
])(
  'one server span for %s, named by the route template',
  async (_name, path, code, name, route) => {
    const { call } = serve()
    expect((await call(path)).status).toBe(code)
    await until(() => servers().length === 1, 'the span')
    const [span] = servers()
    expect(span?.name).toBe(name)
    expect(span?.attributes).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': code,
      ...(route === undefined ? {} : { 'http.route': route }),
    })
  },
)

test('only a streamed response marks its span as a stream', async () => {
  const { call } = serve()
  await (await call('/notes')).arrayBuffer()
  await (await call('/events')).arrayBuffer()
  await until(() => servers().length === 2, 'the spans')
  const marks = Object.fromEntries(
    servers().map((span) => [span.name, span.attributes['basalt.http.stream']]),
  )
  expect(marks).toEqual({ 'GET /notes': undefined, 'GET /events': true })
})

test.each(['/notes/abc', '/anything/SECRET-path', '/notes'])(
  'a guard refusal before routing (%s) is named by a fixed route, never the method alone or the path',
  async (path) => {
    const { call } = serve()
    const response = await call(path, { headers: { authorization: 'Bearer wrong' } })
    expect(response.status).toBe(401)
    await until(() => servers().length === 1, 'the span')
    expect(servers()[0]?.name).toBe('GET /*')
    expect(servers()[0]?.attributes['http.route']).toBe('/*')
    expect(servers()[0]?.attributes['http.response.status_code']).toBe(401)
    expect(everything(servers()[0] as ReadableSpan)).not.toContain('SECRET')
  },
)

test('no header, body, cookie, query or path value is recorded', async () => {
  const { call } = serve()
  const headers = {
    'x-private': 'SECRET-header',
    'user-agent': 'SECRET-agent',
    'x-forwarded-for': 'SECRET-forwarded',
    cookie: 'session=SECRET-cookie',
  }
  const query = '?key=SECRET-query&token=SECRET-token'
  const requests = [
    call(`/notes${query}`, { headers }),
    call(`/notes/SECRET-path${query}`, { headers }),
    call(`/SECRET-unknown${query}`, { method: 'POST', body: 'SECRET-body', headers }),
    call(`/boom${query}`, { headers }),
    call(`/notes${query}`, { headers: { ...headers, authorization: `Bearer ${'z'.repeat(32)}` } }),
  ]
  for (const response of await Promise.all(requests)) await response.arrayBuffer()
  await until(() => servers().length === requests.length, 'the spans')
  // The server spans only: the handler's own child span carries the id it was asked about.
  const spans = servers()
  const leaks = spans.flatMap(
    (span) => everything(span).match(/SECRET-[a-z]+|a{32}|z{32}|error-secret/g) ?? [],
  )
  const keys = [...new Set(spans.flatMap((span) => Object.keys(span.attributes)))].toSorted()
  expect(leaks).toEqual([])
  // `/boom` alone adds `error.type` here: the class, not the message.
  expect(keys).toEqual([
    'error.type',
    'http.request.method',
    'http.response.status_code',
    'http.route',
  ])
  expect(spans.flatMap((span) => span.attributes['error.type'] ?? [])).toEqual(['Error'])
  expect(spans.every((span) => span.events.length === 0 && span.links.length === 0)).toBe(true)
})

test.each([
  ['a thrown error', '/boom', 500, SpanStatusCode.ERROR, 'Error'],
  ['a returned 503', '/unavailable', 503, SpanStatusCode.ERROR, '503'],
  ['a 404', '/nothing', 404, SpanStatusCode.UNSET, undefined],
])(
  '%s: status code %p, span status %p, error.type %p',
  async (_name, path, code, spanStatus, type) => {
    const { call } = serve()
    expect((await call(path)).status).toBe(code)
    await until(() => servers().length === 1, 'the span')
    expect(servers()[0]?.attributes['http.response.status_code']).toBe(code)
    expect(servers()[0]?.status.code).toBe(spanStatus)
    expect(servers()[0]?.attributes['error.type']).toBe(type)
  },
)

class StoreError extends Error {}

test.each([
  ['an error class', () => new StoreError('thrown-secret'), 500, 'StoreError'],
  ['a DOMException', () => new DOMException('thrown-secret', 'TimeoutError'), 500, 'TimeoutError'],
  ['a value that is no Error', () => 'thrown-secret', 500, '_OTHER'],
  ['a thrown 503', () => status(503, 'thrown-secret'), 503, '_OTHER'],
])('a thrown 5xx records the type of %s, not its message', async (_name, thrown, code, type) => {
  const app = new Elysia().use(requestSpan({ tracer })).get('/a', () => {
    throw thrown()
  })
  expect((await app.handle(new Request('http://localhost/a'))).status).toBe(code)
  await until(() => servers().length === 1, 'the span')
  expect(servers()[0]?.attributes['error.type']).toBe(type)
  expect(everything(servers()[0]!)).not.toContain('secret')
})

test('a thrown type is recorded where the app’s own onError answers, only on a 5xx', async () => {
  const app = new Elysia()
    .use(requestSpan({ tracer }))
    .onError(({ path }) => status(path === '/down' ? 503 : 409, 'mapped'))
    .get('/down', () => {
      throw new StoreError('down')
    })
    .get('/taken', () => {
      throw new StoreError('taken')
    })
  for (const path of ['/down', '/taken']) await app.handle(new Request(`http://localhost${path}`))
  await until(() => servers().length === 2, 'the spans')
  expect(servers().map((span) => span.attributes['error.type'])).toEqual(['StoreError', undefined])
})

test.each([
  ['a static route', '/notes', '/notes'],
  ['a dynamic route', '/notes/SECRET-path', '/notes/:id'],
])('a body that does not parse is named by its route, %s', async (_name, path, route) => {
  const app = new Elysia()
    .use(requestSpan({ tracer }))
    .post('/notes', { body: t.Object({ n: t.Number() }) }, () => 'a')
    .post('/notes/:id', { body: t.Object({ n: t.Number() }) }, () => 'a')
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => app.stop(true))
  const response = await fetch(new URL(path, server.url), {
    method: 'POST',
    body: '{SECRET-body',
    headers: { 'content-type': 'application/json' },
  })
  expect(response.status).toBe(400)
  await until(() => servers().length === 1, 'the span')
  expect(servers()[0]?.name).toBe(`POST ${route}`)
  expect(servers()[0]?.attributes).toEqual({
    'http.request.method': 'POST',
    'http.route': route,
    'http.response.status_code': 400,
  })
  expect(everything(servers()[0]!)).not.toContain('SECRET')
})

test.each([
  ['a static route', '/notes', 415, 'POST /notes', '/notes'],
  ['a dynamic route', '/notes/SECRET-path', 415, 'POST /notes/:id', '/notes/:id'],
  ['an unknown path', '/nothing/SECRET-path', 404, 'POST', undefined],
])(
  'a body no parser reads (415) is named by its route, %s',
  async (_name, path, code, name, route) => {
    const app = new Elysia()
      .use(requestSpan({ tracer }))
      .post('/notes', { body: t.Object({ n: t.Number() }) }, () => 'a')
      .post('/notes/:id', { body: t.Object({ n: t.Number() }) }, () => 'a')
    const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
    if (!server) throw new Error('no server')
    stops.push(() => app.stop(true))
    const response = await fetch(new URL(path, server.url), {
      method: 'POST',
      body: 'SECRET-body',
      headers: { 'content-type': 'text/plain' },
    })
    expect(response.status).toBe(code)
    await until(() => servers().length === 1, 'the span')
    expect(servers()[0]?.name).toBe(name)
    expect(servers()[0]?.attributes).toEqual({
      'http.request.method': 'POST',
      'http.response.status_code': code,
      ...(route === undefined ? {} : { 'http.route': route }),
    })
    expect(everything(servers()[0]!)).not.toContain('SECRET')
  },
)

test.each([
  ['an unknown path', '/nothing/SECRET-path', 'POST', undefined],
  ['a path of a dynamic route', '/notes/SECRET-path', 'POST', undefined],
  ['a static route', '/notes', 'POST /notes', '/notes'],
  ['a trailing slash', '/notes/', 'POST /notes', '/notes'],
  ['a route for every method', '/any', 'POST /any', '/any'],
  ['a prefixed plugin route', '/v1/memos', 'POST /v1/memos', '/v1/memos'],
])(
  'a 415 a hook throws before routing names only a template the app registered, %s',
  async (_name, path, name, route) => {
    const app = new Elysia()
      .use(requestSpan({ tracer }))
      .onRequest(() => {
        throw status(415)
      })
      .post('/notes', () => 'a')
      .post('/notes/:id', () => 'a')
      .all('/any', () => 'a')
      .use(new Elysia({ prefix: '/v1' }).post('/memos', () => 'a'))
    const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
    if (!server) throw new Error('no server')
    stops.push(() => app.stop(true))
    const response = await fetch(new URL(path, server.url), { method: 'POST' })
    expect(response.status).toBe(415)
    await until(() => servers().length === 1, 'the span')
    expect(servers()[0]?.name).toBe(name)
    expect(servers()[0]?.attributes['http.route']).toBe(route)
    expect(everything(servers()[0]!)).not.toContain('SECRET')
  },
)

test('a ParseError thrown before routing never names the span by the raw path', async () => {
  const app = new Elysia()
    .use(requestSpan({ tracer }))
    .onRequest(() => {
      throw new ParseError()
    })
    .get('/a', () => 'a')
  await app.handle(new Request('http://localhost/SECRET-path'))
  await until(() => servers().length === 1, 'the span')
  expect(servers()[0]?.name).toBe('GET')
  expect(everything(servers()[0]!)).not.toContain('SECRET')
})

test.each([
  ['by default the caller decides', false, 0],
  ['ignoreRemoteUnsampled keeps the spans', true, 2],
])('an unsampled traceparent: %s', async (_name, ignoreRemoteUnsampled, spans) => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
  const parent = '00f067aa0ba902b7'
  const app = new Elysia()
    .use(requestSpan({ tracer, ignoreRemoteUnsampled }))
    .get('/a', () => tracer.startActiveSpan('handler', (span) => (span.end(), 'a')))
  const headers = { traceparent: `00-${traceId}-${parent}-00` }
  await app.handle(new Request('http://localhost/a', { headers }))
  expect(exporter.getFinishedSpans()).toHaveLength(spans)
  for (const span of exporter.getFinishedSpans()) expect(span.spanContext().traceId).toBe(traceId)
  expect(servers()[0]?.parentSpanContext?.spanId).toBe(spans ? parent : undefined)
})

test('/health gets no span, and the app still answers it', async () => {
  const { call } = serve()
  const response = await call('/health', { headers: { authorization: 'Bearer wrong' } })
  expect([response.status, await response.text()]).toEqual([200, 'ok'])
  await (await call('/notes')).arrayBuffer()
  await until(() => servers().length === 1, 'the span')
  expect(servers().map((span) => span.name)).toEqual(['GET /notes'])
})

test('an ignored or refused request runs with tracing suppressed, so its children record nothing', async () => {
  const seen: boolean[] = []
  const app = new Elysia()
    .use(
      requestSpan({
        tracer,
        ignorePaths: ['/health'],
        shouldTrace: (request) => !new URL(request.url).pathname.startsWith('/private/'),
      }),
    )
    .get('/:name', ({ params }) => {
      seen.push(isTracingSuppressed(context.active()))
      tracer.startActiveSpan('active-child', (span) => span.end())
      const manual = tracer.startSpan(
        'manual-child',
        {},
        trace.setSpan(context.active(), trace.getActiveSpan()!),
      )
      manual.end()
      return params.name
    })
    .get('/private/:id', () => {
      seen.push(isTracingSuppressed(context.active()))
      tracer.startActiveSpan('private-child', (span) => span.end())
      return 'hidden'
    })
  const health = await app.handle(new Request('http://localhost/health'))
  const hidden = await app.handle(new Request('http://localhost/private/1'))
  expect([await health.text(), await hidden.text()]).toEqual(['health', 'hidden'])
  expect(seen).toEqual([true, true])
  expect(exporter.getFinishedSpans()).toEqual([])
  // A traced request is not suppressed: its children and its span are recorded.
  await app.handle(new Request('http://localhost/open'))
  expect(seen).toEqual([true, true, false])
  expect(
    exporter
      .getFinishedSpans()
      .map((span) => span.name)
      .toSorted(),
  ).toEqual(['GET /:name', 'active-child', 'manual-child'])
})

test('the body of an ignored streamed response is read with tracing suppressed', async () => {
  const app = new Elysia()
    .use(requestSpan({ tracer, ignorePaths: ['/ticks'] }))
    .get('/ticks', () => {
      let sent = 0
      // Every pull starts a span, in whatever context the reader is.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          tracer.startActiveSpan('per-pull', (span) => span.end())
          controller.enqueue(new TextEncoder().encode(`data: ${sent}\n\n`))
          if (++sent === 3) controller.close()
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => app.stop(true))
  const body = await (await fetch(new URL('/ticks', server.url))).text()
  expect(body).toContain('data: 2')
  expect(exporter.getFinishedSpans()).toEqual([])
})

test('an inbound traceparent continues its trace; without one the span is a root', async () => {
  const { call } = serve()
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
  const parent = '00f067aa0ba902b7'
  await (
    await call('/notes', { headers: { traceparent: `00-${traceId}-${parent}-01` } })
  ).arrayBuffer()
  await (await call('/notes')).arrayBuffer()
  await until(() => servers().length === 2, 'the spans')
  const [continued, root] = servers()
  expect(continued?.spanContext().traceId).toBe(traceId)
  expect(continued?.parentSpanContext?.spanId).toBe(parent)
  expect(root?.parentSpanContext).toBeUndefined()
  expect(root?.spanContext().traceId).not.toBe(traceId)
})

test('a propagator that lists header names reads them', async () => {
  const listed: string[] = []
  const lister: TextMapPropagator = {
    extract: (given, carrier, getter) => {
      listed.push(...getter.keys(carrier))
      return given
    },
    inject: () => {},
    fields: () => [],
  }
  propagation.disable()
  propagation.setGlobalPropagator(lister)
  try {
    const { call } = serve()
    await (await call('/notes', { headers: { 'x-listed': '1' } })).arrayBuffer()
    expect(listed).toContain('x-listed')
  } finally {
    propagation.disable()
    propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  }
})

test('50 concurrent requests keep their own spans and their children', async () => {
  const { call } = serve()
  const values = Array.from({ length: 50 }, (_, n) => `value-${n}-end`)
  await Promise.all(values.map(async (value) => (await call(`/notes/${value}`)).arrayBuffer()))
  await until(() => servers().length === 50, 'the spans')
  const finished = exporter.getFinishedSpans()
  const children = finished.filter((span) => span.attributes['test.value'] !== undefined)
  expect(new Set(servers().map((span) => span.spanContext().traceId)).size).toBe(50)
  expect(children).toHaveLength(50)
  for (const child of children) {
    const parent = servers().find(
      (span) => span.spanContext().spanId === child.parentSpanContext?.spanId,
    )
    expect(parent?.spanContext().traceId).toBe(child.spanContext().traceId)
  }
  expect(new Set(children.map((child) => child.parentSpanContext?.spanId)).size).toBe(50)
  expect(servers().filter((span) => everything(span).includes('value-'))).toEqual([])
})

test('an SSE span ends with the stream, not at the first byte', async () => {
  const { call } = serve()
  const response = await call('/events')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('no body')
  await reader.read()
  expect(servers()).toHaveLength(0)
  while (!(await reader.read()).done);
  await until(() => servers().length === 1, 'the span')
  const [span] = servers()
  expect(span?.attributes['http.response.status_code']).toBe(200)
  expect(span?.attributes['basalt.http.stream']).toBe(true)
  expect(span ? span.duration[0] * 1000 + span.duration[1] / 1e6 : 0).toBeGreaterThan(50)
})

test.each([
  ['before the answer', '/slow'],
  ['during a stream', '/endless'],
])('an aborted request closes its span, %s', async (_name, path) => {
  const { call } = serve()
  const client = new AbortController()
  const pending = call(path, { signal: client.signal })
  pending.catch(() => {})
  if (path === '/endless') await (await pending).body?.getReader().read()
  else await Bun.sleep(50)
  expect(servers()).toHaveLength(0)
  client.abort()
  await until(() => servers().length === 1, 'the span')
})

test('a span survives with no tracer provider: the default tracer is the global one', async () => {
  const app = new Elysia().use(requestSpan()).get('/a', () => 'a')
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => app.stop(true))
  expect(await (await fetch(new URL('/a', server.url))).text()).toBe('a')
  expect(trace.getTracer('basalt-server')).toBeDefined()
})

test.each([
  [
    'throws',
    () => () => {
      throw new Error('sync-secret')
    },
  ],
  ['rejects', () => () => Promise.reject(new Error('async-secret'))],
])('a fetch handler that %s ends its span with status Error and rethrows', async (_name, inner) => {
  const app = new Elysia().use(requestSpan({ tracer })).wrap(inner)
  await expect(
    Promise.resolve().then(() => app.handle(new Request('http://localhost/a'))),
  ).rejects.toThrow('secret')
  await until(() => servers().length === 1, 'the span')
  expect(servers()[0]?.status).toEqual({ code: SpanStatusCode.ERROR })
  expect(servers()[0]?.attributes['error.type']).toBe('Error')
  expect(everything(servers()[0]!)).not.toContain('secret')
})

test('a request shouldTrace refuses gets no span, and attributes is not asked about it', async () => {
  const asked: string[] = []
  const app = new Elysia()
    .use(
      requestSpan({
        tracer,
        shouldTrace: (request) => !new URL(request.url).pathname.startsWith('/private/'),
        attributes: (request) => {
          asked.push(new URL(request.url).pathname)
          return undefined
        },
      }),
    )
    .get('/private/:id', () => 'hidden')
    .get('/open', () => 'open')
  for (const path of ['/private/1', '/private/unknown/2', '/open']) {
    await app.handle(new Request(`http://localhost${path}`))
  }
  expect(servers().map((span) => span.name)).toEqual(['GET /open'])
  expect(asked).toEqual(['/open'])
})

test('the active span in bearer’s onCaller is the request’s, a 422 included', async () => {
  const app = new Elysia()
    .use(requestSpan({ tracer }))
    .use(
      bearer({
        tokens: parseTokens(`ci:${token}`),
        publicPaths: [],
        onCaller: ({ caller }) => trace.getActiveSpan()?.setAttribute('app.caller', caller),
      }),
    )
    .post('/a', { body: t.Object({ n: t.Number() }) }, () => 'a')
  const response = await app.handle(
    new Request('http://localhost/a', {
      method: 'POST',
      body: '{}',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }),
  )
  expect(response.status).toBe(422)
  await until(() => servers().length === 1, 'the span')
  expect(servers()[0]?.attributes).toMatchObject({
    'app.caller': 'ci',
    'http.response.status_code': 422,
  })
})

test('a span carries what attributes returns, read once, and keeps its own method', async () => {
  let calls = 0
  const app = new Elysia()
    .use(
      requestSpan({
        tracer,
        attributes: (request) => {
          calls++
          return {
            'user_agent.name': request.headers.get('user-agent')?.startsWith('curl/')
              ? 'curl'
              : 'other',
            'http.request.method': 'overridden',
          }
        },
      }),
    )
    .get('/a', () => 'a')
  await app.handle(
    new Request('http://localhost/a', { headers: { 'user-agent': 'curl/agent-secret' } }),
  )
  expect(calls).toBe(1)
  expect(servers()[0]?.attributes).toMatchObject({
    'user_agent.name': 'curl',
    'http.request.method': 'GET',
  })
  expect(everything(servers()[0]!)).not.toContain('secret')
})
