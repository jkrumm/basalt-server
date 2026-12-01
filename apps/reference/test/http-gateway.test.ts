/** The HTTP adapter against a recorded `fetch`: no socket. */
import { expect, test } from 'bun:test'
import { httpGateway } from '../src/adapters/http-gateway.ts'
import type { Delivery } from '../src/ports/gateway.ts'

const message = { id: '00000000-0000-4000-8000-000000000001', path: '/send', body: { count: 1 } }

function gateway(answer: () => Promise<Response>) {
  const requests: { url: string; init: RequestInit }[] = []
  const adapter = httpGateway({
    url: 'https://gateway.example.com/base/',
    token: 'secret-token',
    fetch: (url, init) => {
      requests.push({ url, init })
      return answer()
    },
  })
  return { adapter, requests }
}

test('posts the body with the bearer token and the id as the key', async () => {
  const { adapter, requests } = gateway(async () => new Response('queued', { status: 202 }))
  expect(await adapter.post(message)).toEqual({ ok: true })
  expect(requests).toHaveLength(1)
  expect(requests[0]?.url).toBe('https://gateway.example.com/base/send')
  expect(requests[0]?.init).toMatchObject({
    method: 'POST',
    redirect: 'manual',
    body: '{"count":1}',
    headers: {
      authorization: 'Bearer secret-token',
      'content-type': 'application/json',
      'idempotency-key': message.id,
    },
  })
})

test.each<[number, Delivery]>([
  [200, { ok: true }],
  [302, { ok: false, reason: 'status 302' }],
  [422, { ok: false, reason: 'status 422' }],
  [500, { ok: false, reason: 'status 500' }],
])('reads status %i', async (status, delivery) => {
  const { adapter } = gateway(async () => new Response(null, { status }))
  expect(await adapter.post(message)).toEqual(delivery)
})

test('a network error is a failed delivery', async () => {
  const { adapter } = gateway(() => Promise.reject(new Error('connection refused')))
  expect(await adapter.post(message)).toEqual({ ok: false, reason: 'connection refused' })
})
