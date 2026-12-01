/** Spike S1, pass mark 1 to 5. `SPAN_ADAPTER=official` runs the same tests against the official plugin. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import { adapter, ended, everything, exporter, serverSpans, start, until } from './support/spans.ts'

let app: ReturnType<typeof start>
beforeAll(() => {
  app = start()
})
afterAll(() => app.stop())
beforeEach(async () => {
  await Bun.sleep(30)
  exporter.reset()
  ended.length = 0
})

const figure = (name: string, value: unknown) =>
  console.log(`FIGURE ${adapter} ${name}: ${JSON.stringify(value)}`)

async function one(run: () => Promise<Response>) {
  exporter.reset()
  const response = await run()
  await response.arrayBuffer()
  await until(() => serverSpans().length > 0, 500).catch(() => {})
  await Bun.sleep(20)
  return { response, spans: serverSpans() }
}

const id = '00000000-0000-4000-8000-0000000000ff'

test.each([
  ['a public static route', '/health', { anonymous: true }, 200, 'GET /health', '/health'],
  ['a guarded static route', '/notes', {}, 200, 'GET /notes', '/notes'],
  ['a dynamic route', `/notes/${id}`, {}, 404, 'GET /notes/:id', '/notes/:id'],
  ['a validation failure', '/notes', { method: 'POST', body: '{}' }, 422, 'POST /notes', '/notes'],
  ['a refusal in onRequest', `/notes/${id}`, { anonymous: true }, 401, 'GET', undefined],
  ['an unknown path', '/nothing/private-value', {}, 404, 'GET', undefined],
  ['HEAD, which no route serves', '/health', { method: 'HEAD' }, 404, 'HEAD', undefined],
  ['OPTIONS on a route without it', '/notes', { method: 'OPTIONS' }, 404, 'OPTIONS', undefined],
])('1: one server span for %s', async (_name, path, init, status, name, route) => {
  const { response, spans } = await one(() =>
    app.call(path, { headers: { 'content-type': 'application/json' }, ...init }),
  )
  figure(
    `${_name} (${response.status})`,
    spans.map((s) => [s.name, s.attributes]),
  )
  expect(response.status).toBe(status)
  expect(spans).toHaveLength(1)
  expect(spans[0]?.name).toBe(name)
  expect(spans[0]?.attributes).toEqual({
    'http.request.method': (init as RequestInit).method ?? 'GET',
    'http.response.status_code': status,
    ...(route === undefined ? {} : { 'http.route': route }),
  })
})

test('2: 50 concurrent requests keep their own context', async () => {
  const values = Array.from({ length: 50 }, (_, i) => `value-${i}-end`)
  const answers = await Promise.all(
    values.map(async (value) => {
      const response = await app.call(`/spans/${value}`)
      return (await response.json()) as { value: string; traceId: string; spanId: string }
    }),
  )
  await until(() => serverSpans().length >= 50)
  const servers = serverSpans()
  const children = exporter.getFinishedSpans().filter((s) => s.attributes['test.value'])
  const ofOwnRequest = children.filter((span) => {
    const answer = answers.find((a) => a.value === span.attributes['test.value'])
    return (
      span.spanContext().traceId === answer?.traceId &&
      (adapter === 'official' || span.parentSpanContext?.spanId === answer?.spanId)
    )
  })
  const foreign = servers.filter((s) => everything(s).includes('value-'))
  figure('concurrency', {
    servers: servers.length,
    traces: new Set(servers.map((s) => s.spanContext().traceId)).size,
    children: children.length,
    childrenUnderOwnRequest: ofOwnRequest.length,
    serverSpansHoldingAPathValue: foreign.length,
  })
  expect(servers).toHaveLength(50)
  expect(new Set(servers.map((s) => s.spanContext().traceId)).size).toBe(50)
  expect(children).toHaveLength(100)
  expect(ofOwnRequest).toHaveLength(100)
  for (const span of servers) expect(span.parentSpanContext).toBeUndefined()
  expect(foreign).toHaveLength(0)
})

test('3: no header, body, cookie, query or path value is recorded', async () => {
  const carried = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-private': 'SECRET-header',
      'user-agent': 'SECRET-agent',
      'x-forwarded-for': 'SECRET-forwarded',
      cookie: 'session=SECRET-cookie',
    },
    body: JSON.stringify({ body: 'SECRET-body' }),
  }
  const query = '?key=SECRET-query&token=SECRET-token'
  const requests = [
    () => app.call(`/notes${query}`, carried),
    () => app.call(`/notes${query}`, { ...carried, anonymous: true }),
    () => app.call(`/notes/SECRET-path${query}`, { headers: carried.headers }),
    () => app.call(`/SECRET-unknown${query}`, carried),
    () => app.call(`/boom${query}`, { headers: carried.headers }),
    () => app.call(`/unavailable${query}`, { headers: carried.headers }),
  ]
  for (const request of requests) await (await request()).arrayBuffer()
  await until(() => serverSpans().length >= requests.length)
  await Bun.sleep(50)
  const spans = exporter.getFinishedSpans()
  const leaks = spans.flatMap((s) => everything(s).match(/SECRET-[a-z]+|a{32}|error-secret/g) ?? [])
  const keys = [...new Set(spans.flatMap((s) => Object.keys(s.attributes)))].toSorted()
  figure('recorded', {
    spans: spans.length,
    leaks: leaks.length,
    leaked: [...new Set(leaks)],
    keys,
    events: spans.reduce((sum, s) => sum + s.events.length, 0),
  })
  expect(leaks).toEqual([])
  expect(keys).toEqual(['http.request.method', 'http.response.status_code', 'http.route'])
  expect(spans.every((s) => s.kind === SpanKind.SERVER && s.events.length === 0)).toBe(true)
})

test('4: an SSE span ends with the stream, not at the first byte', async () => {
  const began = performance.now()
  const response = await app.call('/events')
  const reader = response.body!.getReader()
  const first = await reader.read()
  const firstByte = performance.now() - began
  const openAtFirstByte = serverSpans().length === 0
  let text = new TextDecoder().decode(first.value)
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    text += new TextDecoder().decode(chunk.value)
  }
  const streamEnd = performance.now() - began
  await until(() => serverSpans().length === 1)
  const [span] = serverSpans()
  const lasted = span!.duration[0] * 1000 + span!.duration[1] / 1e6
  const inner = exporter.getFinishedSpans().find((s) => s.name === 'inside-stream')
  figure('sse', {
    firstByteMs: Math.round(firstByte),
    streamEndMs: Math.round(streamEnd),
    spanMs: Math.round(lasted),
    openAtFirstByte,
    childInStreamHasServerParent: inner?.parentSpanContext?.spanId === span!.spanContext().spanId,
  })
  expect(text).toContain('three')
  expect(openAtFirstByte).toBe(true)
  expect(firstByte).toBeLessThan(250)
  expect(lasted).toBeGreaterThan(550)
  expect(inner?.parentSpanContext?.spanId).toBe(span!.spanContext().spanId)
  expect(serverSpans()).toHaveLength(1)
})

test.each([
  ['before the answer', '/slow', false],
  ['during a stream', '/events/endless', true],
])('4: an aborted request closes its span, %s', async (_name, path, reads) => {
  const controller = new AbortController()
  const pending = app.call(path, { signal: controller.signal })
  pending.catch(() => {})
  if (reads) {
    const response = await pending
    await response.body!.getReader().read()
  }
  await Bun.sleep(150)
  const openBefore = serverSpans().length === 0
  const aborted = performance.now()
  controller.abort()
  await until(() => serverSpans().length === 1, 2000).catch(() => {})
  const closedAfter =
    ended[0] === undefined ? undefined : Math.round((ended[0] - aborted) * 10) / 10
  figure(`abort ${_name}`, {
    openBefore,
    closedAfterMs: closedAfter,
    attributes: serverSpans()[0]?.attributes,
  })
  expect(openBefore).toBe(true)
  expect(serverSpans()).toHaveLength(1)
  expect(closedAfter).toBeLessThan(2000)
})

test.each([
  ['a thrown error', '/boom', 500],
  ['a returned 503', '/unavailable', 503],
])('5: %s sets status Error and the status code', async (_name, path, status) => {
  const { spans } = await one(() => app.call(path))
  figure(
    _name,
    spans.map((s) => [s.status, s.attributes['http.response.status_code']]),
  )
  expect(spans).toHaveLength(1)
  expect(spans[0]?.status).toEqual({ code: SpanStatusCode.ERROR })
  expect(spans[0]?.attributes['http.response.status_code']).toBe(status)
})

test('5: a 4xx leaves the status unset', async () => {
  const { spans } = await one(() => app.call('/nothing'))
  expect(spans[0]?.status.code).toBe(SpanStatusCode.UNSET)
})

test('5: a stream that breaks ends its span with status Error', async () => {
  const response = await app.call('/events/breaks')
  await response.text().catch(() => {})
  await until(() => serverSpans().length === 1, 2000).catch(() => {})
  figure(
    'broken stream',
    serverSpans().map((s) => [s.status, s.attributes]),
  )
  expect(serverSpans()[0]?.status.code).toBe(SpanStatusCode.ERROR)
  expect(everything(serverSpans()[0]!)).not.toContain('stream-secret')
})
