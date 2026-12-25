/** The notes' WebSocket through a real listener: the guard, the frames, a client that talks, and the drain. */
import { DRAIN_CLOSE_CODE, DRAIN_DEADLINE_MS, SOCKETS_BOUND_MS } from 'basalt-server/lifecycle'
import { until } from 'basalt-server/test'
import { afterEach, expect, test } from 'bun:test'
import { createNote } from '../src/services/notes.ts'
import { listenOptions } from '../src/http/app.ts'
import { TOO_SLOW, UNSUPPORTED_DATA } from '../src/http/socket.ts'
import { fakeApp, TOKEN } from './support/app.ts'

const headers = { authorization: `Bearer ${TOKEN}` }
const stops: (() => unknown)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function setup(options: { readonly backpressureLimit?: number } = {}) {
  const fake = await fakeApp()
  const server = fake.app.listen({
    port: 0,
    hostname: '127.0.0.1',
    ...listenOptions(fake.sockets),
    websocket: { ...fake.sockets.handler, ...options },
  }).server
  if (!server) throw new Error('no server')
  stops.push(() => fake.app.stop(true))
  const base = server.url.origin
  /** An open socket that keeps its frames and says how it closed. */
  const connect = async (init: { headers?: Record<string, string> } = { headers }) => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/notes/socket`, init)
    const frames: unknown[] = []
    socket.addEventListener('message', (message) => frames.push(JSON.parse(String(message.data))))
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener('close', (event) => resolve(event.code))
    })
    stops.push(() => socket.close())
    await until(() => frames.length > 0 || socket.readyState > 1, 'the socket to open')
    return { socket, frames, closed }
  }
  return { ...fake, base, connect }
}

test('says ready, then sends each new note as a frame, in order', async () => {
  const { connect, services } = await setup()
  const { frames } = await connect()
  expect(frames).toEqual([{ event: 'ready', data: {} }])
  const created = []
  for (const body of ['first', 'second']) created.push(await services.run(createNote({ body })))
  await until(() => frames.length === 3, 'two note frames')
  expect(frames.slice(1)).toEqual(
    created.map((note) => ({
      event: 'note',
      data: { id: note.id, body: note.body, createdAt: note.createdAt.toISOString() },
    })),
  )
})

test('a connection without a valid token is refused before the upgrade', async () => {
  const { base } = await setup()
  const plain = await fetch(`${base}/notes/socket`, {
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-version': '13',
      'sec-websocket-key': btoa('sixteen-bytes-ok'),
    },
  })
  expect([plain.status, plain.headers.get('www-authenticate')]).toEqual([401, 'Bearer'])
})

test('a request that is no upgrade is told what the route is for', async () => {
  const { base } = await setup()
  const response = await fetch(`${base}/notes/socket`, { headers })
  expect([
    response.status,
    response.headers.get('upgrade'),
    response.headers.get('content-type'),
  ]).toEqual([426, 'websocket', 'application/problem+json'])
  expect(((await response.json()) as { type: string }).type).toBe('upgrade_required')
})

test('the server takes no message: a client that sends one is closed with 1003', async () => {
  const { connect, sockets } = await setup()
  const { socket, closed } = await connect()
  socket.send('hello')
  expect(await closed).toBe(UNSUPPORTED_DATA)
  await until(async () => (await sockets.drain()) === 0, 'the socket to leave')
})

test('a feed that ends under an open socket closes it with 1013', async () => {
  const { connect, services } = await setup()
  const { closed } = await connect()
  services.feed.close()
  expect(await closed).toBe(TOO_SLOW)
})

test('a socket whose buffer is full is closed with 1013, not left short of a note', async () => {
  const { connect, services } = await setup({ backpressureLimit: 1024 })
  const { socket, closed } = await connect()
  const reason = new Promise<string>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event.reason))
  })
  // Published in one turn, so the client reads nothing in between: fewer notes than the feed's backlog, each large.
  const body = 'x'.repeat(1024 * 1024)
  for (let n = 0; n < 32; n++) {
    services.feed.publish({ id: String(n), body, createdAt: new Date(0) })
  }
  expect([await closed, await reason]).toEqual([TOO_SLOW, 'the client is too slow'])
})

test('the drain closes every socket with the drain code and answers how many stayed', async () => {
  const { connect, sockets } = await setup()
  const first = await connect()
  const second = await connect()
  expect(await sockets.drain()).toBe(0)
  expect([await first.closed, await second.closed]).toEqual([DRAIN_CLOSE_CODE, DRAIN_CLOSE_CODE])
  expect(await sockets.drain()).toBe(0)
})

test('the steps of the drain, each at its longest, fit inside the deadline of the process', () => {
  // The sockets' bound, then the listener's grace for requests and its bound after them (5 s each, drainListener's own).
  const listener = 5_000 + 5_000
  expect(SOCKETS_BOUND_MS + listener).toBeLessThan(DRAIN_DEADLINE_MS)
})
