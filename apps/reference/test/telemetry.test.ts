/** The app's telemetry against a stub OTLP receiver. */
import { expect, test } from 'bun:test'
import { createOtlpSender } from 'basalt-server/telemetry'
import { parseEnv } from '../src/env.ts'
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
