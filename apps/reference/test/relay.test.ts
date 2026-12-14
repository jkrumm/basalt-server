/** The OTLP relay: what reaches the collector, what never does, and what the page is told when it does not go through. */
import { PROBLEM_TYPE } from 'basalt-server/elysia'
import { freePort } from 'basalt-server/test'
import { afterEach, expect, test } from 'bun:test'
import { RELAY_MAX_BODY_BYTES, relaySender } from '../src/http/relay.ts'
import { fakeApp, TOKEN } from './support/app.ts'

const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

/** A collector that keeps what it is sent and answers `status`. */
function collector(status = 200) {
  const received: { path: string; headers: Headers; bytes: Uint8Array }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        bytes: new Uint8Array(await request.arrayBuffer()),
      })
      return new Response('{}', { status })
    },
  })
  stops.push(() => server.stop(true))
  return { endpoint: server.url.origin, received }
}

async function relayed(
  endpoint: string | undefined,
  init: {
    signal?: string
    type?: string
    body?: string | Uint8Array<ArrayBuffer>
    encoding?: string
  } = {},
) {
  const sender = relaySender(endpoint, { authorization: 'Bearer collector' })
  const { app } = await fakeApp(sender ? { relay: sender } : {})
  return app.handle(
    new Request(`http://localhost/telemetry/${init.signal ?? 'traces'}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        cookie: 'session=page',
        'x-forwarded-for': 'the page',
        'content-type': init.type ?? 'application/x-protobuf',
        ...(init.encoding ? { 'content-encoding': init.encoding } : {}),
      },
      body: init.body ?? new Uint8Array([1, 2, 3]),
    }),
  )
}

test('forwards the bytes with the collector credentials and nothing of the page', async () => {
  const { endpoint, received } = collector()
  const response = await relayed(endpoint, { signal: 'metrics', encoding: 'gzip' })
  expect([response.status, await response.json()]).toEqual([202, { outcome: 'accepted' }])
  const [sent] = received
  expect(sent?.path).toBe('/v1/metrics')
  expect([...(sent?.bytes ?? [])]).toEqual([1, 2, 3])
  expect(sent?.headers.get('authorization')).toBe('Bearer collector')
  expect(sent?.headers.get('content-type')).toBe('application/x-protobuf')
  expect(sent?.headers.get('content-encoding')).toBe('gzip')
  expect(sent?.headers.get('cookie')).toBeNull()
  expect(sent?.headers.get('x-forwarded-for')).toBeNull()
})

test('a JSON body goes as JSON', async () => {
  const { endpoint, received } = collector()
  const response = await relayed(endpoint, {
    signal: 'logs',
    type: 'application/json',
    body: '{"resourceLogs":[]}',
  })
  expect(response.status).toBe(202)
  expect(received[0]?.headers.get('content-type')).toBe('application/json')
  expect(new TextDecoder().decode(received[0]?.bytes)).toBe('{"resourceLogs":[]}')
})

test('answers no signal but the three the collector knows', async () => {
  const { endpoint, received } = collector()
  expect((await relayed(endpoint, { signal: 'profiles' })).status).toBe(422)
  expect(received).toEqual([])
})

test.each([
  [
    'a body past the limit',
    413,
    'payload_too_large',
    async () => collector().endpoint,
    new Uint8Array(RELAY_MAX_BODY_BYTES + 1),
  ],
  [
    'a collector that refuses',
    502,
    'collector_unavailable',
    async () => collector(500).endpoint,
    undefined,
  ],
  [
    'a collector that is not there',
    502,
    'collector_unavailable',
    async () => `http://127.0.0.1:${await freePort()}`,
    undefined,
  ],
  ['no collector configured', 503, 'telemetry_disabled', async () => undefined, undefined],
])('%s is a %i problem with a fixed sentence', async (_name, status, type, endpoint, body) => {
  const response = await relayed(await endpoint(), body ? { body } : {})
  expect([response.status, response.headers.get('content-type')]).toEqual([status, PROBLEM_TYPE])
  const problem = (await response.json()) as { type: string; detail: string }
  expect(problem.type).toBe(type)
  expect(problem.detail).not.toMatch(/127\.0\.0\.1|ECONN|500/)
})
