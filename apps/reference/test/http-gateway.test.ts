/** The gateway against a local stub over HTTP: what it sends, the statuses it reads, and its resilience. */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { recordingTelemetry } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type { Delivery } from '../src/core/outbox.ts'
import { Gateway, httpGateway } from '../src/services/gateway.ts'

const message = { id: '00000000-0000-4000-8000-000000000001', path: '/send', body: { count: 1 } }

type Seen = { method: string; path: string; body: string; headers: Record<string, string | null> }

/** A gateway on a free port that answers what `answer` says to the Nth request. */
function stub(answer: (n: number) => Response) {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      seen.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: await request.text(),
        headers: {
          authorization: request.headers.get('authorization'),
          'content-type': request.headers.get('content-type'),
          'idempotency-key': request.headers.get('idempotency-key'),
        },
      })
      return answer(seen.length)
    },
  })
  return { url: `${server.url.origin}/base/`, seen, stop: () => server.stop(true) }
}

async function withGateway<A>(
  url: string,
  use: (gateway: Gateway['Service']) => Effect.Effect<A>,
  extra: Layer.Layer<never> = Layer.empty,
) {
  const runtime = ManagedRuntime.make(
    httpGateway({ url, token: 'secret-token' }).pipe(Layer.provideMerge(extra)),
  )
  try {
    return await runtime.runPromise(Gateway.use(use))
  } finally {
    await runtime.dispose()
  }
}

test('posts the body with the bearer token and the id as the key, and follows no redirect', async () => {
  const gateway = stub((n) =>
    n === 1
      ? new Response('queued', { status: 202 })
      : Response.redirect('http://127.0.0.1:9/', 302),
  )
  try {
    expect(await withGateway(gateway.url, (g) => g.post(message))).toEqual({ ok: true })
    expect(await withGateway(gateway.url, (g) => g.post(message))).toEqual({
      ok: false,
      reason: 'status 302',
    })
    expect(gateway.seen).toHaveLength(2)
    expect(gateway.seen[0]).toEqual({
      method: 'POST',
      path: '/base/send',
      body: '{"count":1}',
      headers: {
        authorization: 'Bearer secret-token',
        'content-type': 'application/json',
        'idempotency-key': message.id,
      },
    })
  } finally {
    await gateway.stop()
  }
})

test.each<[number, Delivery, number]>([
  [200, { ok: true }, 1],
  [422, { ok: false, reason: 'status 422' }, 1],
  [500, { ok: false, reason: 'status 500' }, 3],
])('reads status %i after %#', async (status, delivery, requests) => {
  const gateway = stub(() => new Response(null, { status }))
  try {
    expect(await withGateway(gateway.url, (g) => g.post(message))).toEqual(delivery)
    // A transient status is tried twice more inside the attempt, under the same key.
    expect(gateway.seen.map((seen) => seen.headers['idempotency-key'])).toEqual(
      Array.from({ length: requests }, () => message.id),
    )
  } finally {
    await gateway.stop()
  }
})

test('a transient failure that clears inside the attempt is a delivery', async () => {
  const gateway = stub((n) => new Response(null, { status: n < 3 ? 503 : 202 }))
  try {
    expect(await withGateway(gateway.url, (g) => g.post(message))).toEqual({ ok: true })
    expect(gateway.seen).toHaveLength(3)
  } finally {
    await gateway.stop()
  }
})

test('a Retry-After past five seconds ends the attempt at once', async () => {
  const gateway = stub(() => new Response(null, { status: 503, headers: { 'retry-after': '30' } }))
  try {
    const began = performance.now()
    expect(await withGateway(gateway.url, (g) => g.post(message))).toEqual({
      ok: false,
      reason: 'status 503',
    })
    expect(gateway.seen).toHaveLength(1)
    expect(performance.now() - began).toBeLessThan(2000)
  } finally {
    await gateway.stop()
  }
})

test('a network error is a failed delivery', async () => {
  const gateway = stub(() => new Response(null))
  await gateway.stop()
  const delivery = await withGateway(gateway.url, (g) => g.post(message))
  expect(delivery.ok).toBe(false)
  expect((delivery as { reason: string }).reason).not.toBe('')
})

test('five failed attempts open the circuit: the sixth sends nothing', async () => {
  const gateway = stub(() => new Response(null, { status: 503 }))
  try {
    const outcomes = await withGateway(gateway.url, (g) =>
      Effect.forEach(Array.from({ length: 6 }), () => g.post(message)),
    )
    expect(gateway.seen).toHaveLength(15)
    expect(outcomes.slice(0, 5)).toEqual(
      Array.from({ length: 5 }, () => ({ ok: false, reason: 'status 503' })),
    )
    expect(outcomes[5]?.ok).toBe(false)
    expect((outcomes[5] as { reason: string }).reason).toMatch(/circuit/i)
  } finally {
    await gateway.stop()
  }
}, 30_000)

test('the retries of one attempt are client spans under the span that runs it', async () => {
  const telemetry = recordingTelemetry()
  const gateway = stub((n) => new Response(null, { status: n < 3 ? 503 : 202 }))
  try {
    await withGateway(
      gateway.url,
      (g) => g.post(message).pipe(Effect.withSpan('outbox.deliver')),
      OtelTracer.layerGlobal,
    )
  } finally {
    await gateway.stop()
    telemetry.stop()
  }
  const parent = telemetry.spans.find((span) => span.name === 'outbox.deliver')
  const clients = telemetry.spans.filter((span) => span.parentSpanId === parent?.spanId)
  expect(clients.map((span) => span.attributes['http.response.status_code'])).toEqual([
    503, 503, 202,
  ])
})
