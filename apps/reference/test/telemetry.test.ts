/** The app's telemetry against a stub OTLP receiver. */
import { expect, spyOn, test } from 'bun:test'
import { recordingTelemetry } from 'basalt-server/test'
import { createLog, createOtlpSender, withSpan } from 'basalt-server/telemetry'
import { parseEnv } from '../src/core/env.ts'
import { startAppTelemetry } from '../src/telemetry.ts'

test('replays an already encoded batch and reports collector failures', async () => {
  const received = Promise.withResolvers<{ path: string; headers: Headers; body: string }>()
  const release = Promise.withResolvers<void>()
  const receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname !== '/v1/logs') return new Response(null, { status: 503 })
      received.resolve({ path: pathname, headers: request.headers, body: await request.text() })
      await release.promise
      return new Response('{}')
    },
  })
  const options = { timeoutMs: 5_000, maxInFlight: 1 }
  const sender = createOtlpSender({
    ...options,
    endpoint: `${receiver.url.href}//`,
    headers: { 'x-key': 'example', 'Content-Type': 'text/plain' },
  })
  const batch = {
    signal: 'logs',
    encoding: 'json',
    body: '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"timeUnixNano":"1000000000"}]}]}]}',
  } as const

  try {
    const sending = sender.send(batch)
    const request = await received.promise
    expect(request.path).toBe('/v1/logs')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.get('x-key')).toBe('example')
    expect(request.body).toBe(batch.body)
    expect(await sender.send(batch)).toEqual({ outcome: 'busy' })
    release.resolve()
    expect(await sending).toEqual({ outcome: 'accepted' })
    expect(await sender.send({ ...batch, signal: 'traces' })).toEqual({
      outcome: 'refused',
      status: 503,
    })
  } finally {
    release.resolve()
    await receiver.stop(true)
  }
  const unreachable = await sender.send(batch)
  expect(unreachable).toMatchObject({ outcome: 'unreachable' })
  expect((unreachable as { error: string }).error).not.toBe('')
  expect(await createOtlpSender(options).send(batch)).toEqual({ outcome: 'disabled' })
  expect(() => createOtlpSender({ ...options, maxInFlight: 0 })).toThrow(RangeError)
  expect(() => createOtlpSender({ ...options, timeoutMs: 0 })).toThrow(RangeError)
})

test('a timed-out protobuf POST releases its slot without following redirects', async () => {
  const release = Promise.withResolvers<void>()
  let posts = 0
  const receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/traces') {
        await release.promise
        return new Response()
      }
      posts++
      if (request.headers.get('content-type') !== 'application/x-protobuf') {
        return new Response(null, { status: 415 })
      }
      return new Response(null, { status: 307, headers: { location: '/v1/metrics' } })
    },
  })
  const sender = createOtlpSender({ endpoint: receiver.url.href, timeoutMs: 250, maxInFlight: 1 })
  const batch = { signal: 'traces', encoding: 'protobuf', body: new ArrayBuffer(0) } as const
  try {
    const timedOut = await sender.send(batch)
    expect(timedOut).toMatchObject({ outcome: 'timeout' })
    expect((timedOut as { error: string }).error).not.toBe('')
    expect(await sender.send({ ...batch, signal: 'metrics' })).toEqual({
      outcome: 'refused',
      status: 307,
    })
    expect(posts).toBe(1)
  } finally {
    release.resolve()
    await receiver.stop(true)
  }
})

test('relays a browser body with the exporter headers and none of the client, within the limits', async () => {
  const received: { headers: Headers; body: Uint8Array }[] = []
  const release = Promise.withResolvers<void>()
  const collector = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/logs') await release.promise
      else received.push({ headers: request.headers, body: await request.bytes() })
      return new Response('{}')
    },
  })
  const sender = createOtlpSender({
    endpoint: collector.url.href,
    headers: { authorization: 'Bearer exporter' },
    timeoutMs: 250,
    maxInFlight: 4,
    maxBodyBytes: 64,
  })
  const payload = Bun.gzipSync('{"resourceSpans":[]}')
  const browser = new Request('http://app.invalid/otel', {
    method: 'POST',
    headers: {
      authorization: 'Bearer browser',
      cookie: 'session=browser',
      'content-encoding': 'gzip',
    },
    body: payload,
  })
  try {
    expect(
      await sender.send({
        signal: 'traces',
        encoding: 'json',
        contentEncoding: browser.headers.get('content-encoding'),
        body: await browser.arrayBuffer(),
      }),
    ).toEqual({ outcome: 'accepted' })
    const [sent] = received
    expect(sent?.headers.get('authorization')).toBe('Bearer exporter')
    expect(sent?.headers.get('cookie')).toBeNull()
    expect(sent?.headers.get('content-type')).toBe('application/json')
    expect(sent?.headers.get('content-encoding')).toBe('gzip')
    expect(sent?.body).toEqual(new Uint8Array(payload))

    for (const body of [new Uint8Array(65), 'ä'.repeat(33)]) {
      expect(await sender.send({ signal: 'traces', encoding: 'json', body })).toEqual({
        outcome: 'too_large',
      })
    }
    expect(received).toHaveLength(1)

    expect(await sender.send({ signal: 'logs', encoding: 'json', body: '{}' })).toMatchObject({
      outcome: 'timeout',
    })
    expect(() => createOtlpSender({ timeoutMs: 1, maxInFlight: 1, maxBodyBytes: 0 })).toThrow(
      RangeError,
    )
  } finally {
    release.resolve()
    await collector.stop(true)
  }
})

/** A collector answering every POST with the same 2xx response. */
async function answering(response: () => Response, batch: { encoding: 'json' | 'protobuf' }) {
  const receiver = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: response })
  try {
    const sender = createOtlpSender({
      endpoint: receiver.url.href,
      timeoutMs: 5_000,
      maxInFlight: 1,
    })
    return await sender.send(
      batch.encoding === 'json'
        ? { signal: 'logs', encoding: 'json', body: '{}' }
        : { signal: 'logs', encoding: 'protobuf', body: new ArrayBuffer(0) },
    )
  } finally {
    await receiver.stop(true)
  }
}

/** A varint, a length-delimited field and a message, as a collector's protobuf response is written. */
const varint = (value: number) => {
  const bytes: number[] = []
  let rest = value
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  return [...bytes, rest]
}
const delimited = (field: number, payload: number[]) => [
  (field << 3) | 2,
  ...varint(payload.length),
  ...payload,
]
const partialResponse = (rejected: number, message: string) =>
  new Uint8Array(
    delimited(1, [(1 << 3) | 0, ...varint(rejected), ...delimited(2, [...Buffer.from(message)])]),
  )

test('reports a JSON partial success of a 2xx response, and only a partial success', async () => {
  const json = (body: unknown) => () =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  expect(
    await answering(
      json({ partialSuccess: { rejectedLogRecords: '3', errorMessage: 'too old' } }),
      {
        encoding: 'json',
      },
    ),
  ).toEqual({ outcome: 'accepted', rejected: 3, rejectedMessage: 'too old' })
  expect(
    await answering(json({ partialSuccess: { rejectedLogRecords: 2 } }), { encoding: 'json' }),
  ).toEqual({ outcome: 'accepted', rejected: 2, rejectedMessage: '' })
  expect(
    await answering(json({ partialSuccess: { errorMessage: 'x'.repeat(300) } }), {
      encoding: 'json',
    }),
  ).toEqual({ outcome: 'accepted', rejected: 0, rejectedMessage: 'x'.repeat(200) })
  // Cut at 200 characters, never inside a surrogate pair.
  expect(
    await answering(json({ partialSuccess: { errorMessage: 'a'.repeat(199) + '😀😀' } }), {
      encoding: 'json',
    }),
  ).toEqual({ outcome: 'accepted', rejected: 0, rejectedMessage: 'a'.repeat(199) + '😀' })
  for (const body of [
    {},
    { partialSuccess: {} },
    { partialSuccess: { rejectedLogRecords: '0' } },
  ]) {
    expect(await answering(json(body), { encoding: 'json' })).toEqual({ outcome: 'accepted' })
  }
})

test('reports a protobuf partial success of a 2xx response', async () => {
  const protobuf = (body: Uint8Array) => () =>
    new Response(body, { headers: { 'content-type': 'application/x-protobuf' } })
  expect(
    await answering(protobuf(partialResponse(300, 'queue full')), { encoding: 'protobuf' }),
  ).toEqual({ outcome: 'accepted', rejected: 300, rejectedMessage: 'queue full' })
  expect(await answering(protobuf(partialResponse(0, '')), { encoding: 'protobuf' })).toEqual({
    outcome: 'accepted',
  })
})

test('an empty, undecodable or oversized 2xx body is plain accepted', async () => {
  const bodies = [
    () => new Response(),
    () => new Response('{}'),
    () => new Response('not a response at all'),
    () => new Response(partialResponse(5, 'cut').subarray(0, 4)),
    () =>
      new Response('{"partialSuccess":{"rejectedLogRecords":1', {
        headers: { 'content-type': 'application/json' },
      }),
    () =>
      new Response(JSON.stringify({ partialSuccess: { errorMessage: 'a'.repeat(70_000) } }), {
        headers: { 'content-type': 'application/json' },
      }),
  ]
  for (const body of bodies) {
    expect(await answering(body, { encoding: 'json' })).toEqual({ outcome: 'accepted' })
  }
})

test('work outside Effect runs in a span of its own', async () => {
  const recording = recordingTelemetry()
  try {
    expect(await withSpan('notes.export', { attributes: { format: 'json' } }, () => 3)).toBe(3)
  } finally {
    recording.stop()
  }
  expect(recording.spans).toMatchObject([{ name: 'notes.export', attributes: { format: 'json' } }])
})

test("the app's export carries no error message of a log record", async () => {
  const bodies: string[] = []
  const receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/logs') bodies.push(await request.text())
      return new Response()
    },
  })
  const telemetry = startAppTelemetry(
    parseEnv({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url.href,
    }),
  )
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  try {
    createLog({ scope: 'basalt-reference' }).error('failed', { error: new Error('secret-note') })
  } finally {
    await telemetry.shutdown()
    printed.mockRestore()
    await receiver.stop(true)
  }
  expect(bodies.join()).toContain('exception.stacktrace')
  expect(bodies.join()).not.toContain('secret-note')
})

test('a log line is recorded in the active trace', async () => {
  const recording = recordingTelemetry()
  const printed = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const log = createLog({ scope: 'basalt-reference' })
    await withSpan('notes.export', {}, () => log.info('exported', { notes: 2 }))
    const [span] = recording.spans
    expect(span).toBeDefined()
    expect(recording.logs).toMatchObject([
      { body: 'exported', attributes: { notes: 2 }, traceId: span?.traceId, spanId: span?.spanId },
    ])
    expect(printed).toHaveBeenCalledWith('exported {"notes":2}')
  } finally {
    printed.mockRestore()
    recording.stop()
  }
})

test('sends the uptime gauge with the resource attributes', async () => {
  const metrics = Promise.withResolvers<{ body: string; key: string | null }>()
  const receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/metrics') {
        // Protobuf carries its strings as they are, so the names can be read from the bytes.
        metrics.resolve({ body: await request.text(), key: request.headers.get('x-key') })
      }
      return new Response()
    },
  })
  const telemetry = startAppTelemetry(
    parseEnv({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      APP_ENV: 'prod',
      GIT_SHA: '0123456789abcdef',
      HOST_LABEL: 'example-host',
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url.href,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-key=example',
    }),
    50,
  )
  try {
    const { body, key } = await metrics.promise
    for (const text of [
      'process.uptime',
      'service.name',
      'basalt-reference',
      'service.namespace',
      'service.version',
      '0123456',
      'deployment.environment.name',
      'prod',
      'host.name',
      'example-host',
    ]) {
      expect(body).toContain(text)
    }
    expect(body).not.toContain('01234567')
    expect(key).toBe('example')
  } finally {
    await telemetry.shutdown()
    await receiver.stop(true)
  }
}, 10_000)
