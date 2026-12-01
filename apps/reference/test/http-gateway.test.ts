/** The HTTP adapter against a recorded `fetch`: no socket. */
import { recordingFetch } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import { httpGateway } from '../src/adapters/http-gateway.ts'
import type { Delivery } from '../src/ports/gateway.ts'

const message = { id: '00000000-0000-4000-8000-000000000001', path: '/send', body: { count: 1 } }

function gateway(answer: (request: Request) => Response | Promise<Response>) {
  const { fetch, calls } = recordingFetch(answer)
  const adapter = httpGateway({
    url: 'https://gateway.example.com/base/',
    token: 'secret-token',
    fetch,
  })
  return { adapter, calls }
}

test('posts the body with the bearer token and the id as the key', async () => {
  const redirects: string[] = []
  const { adapter, calls } = gateway((request) => {
    redirects.push(request.redirect)
    return new Response('queued', { status: 202 })
  })
  expect(await adapter.post(message)).toEqual({ ok: true })
  expect(calls).toEqual([
    {
      method: 'POST',
      url: 'https://gateway.example.com/base/send',
      body: '{"count":1}',
      headers: {
        authorization: 'Bearer secret-token',
        'content-type': 'application/json',
        'idempotency-key': message.id,
      },
    },
  ])
  expect(redirects).toEqual(['manual'])
})

test.each<[number, Delivery]>([
  [200, { ok: true }],
  [302, { ok: false, reason: 'status 302' }],
  [422, { ok: false, reason: 'status 422' }],
  [500, { ok: false, reason: 'status 500' }],
])('reads status %i', async (status, delivery) => {
  const { adapter } = gateway(() => new Response(null, { status }))
  expect(await adapter.post(message)).toEqual(delivery)
})

test('a network error is a failed delivery', async () => {
  const { adapter } = gateway(() => Promise.reject(new Error('connection refused')))
  expect(await adapter.post(message)).toEqual({ ok: false, reason: 'connection refused' })
})
