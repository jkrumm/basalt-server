/**
 * The event stream through a real listener. A server with such a route moves to a new Elysia candidate
 * only when this file passes on it.
 */
import { encodeFrame, FEED_BACKLOG, SSE_HEARTBEAT_MS } from 'basalt-server/elysia'
import { until } from 'basalt-server/test'
import { afterAll, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import { sse } from 'elysia'
import { createNote } from '../src/services/notes.ts'
import { OutboxStore } from '../src/services/outbox.ts'
import { fakeApp, TOKEN as token } from './support/app.ts'
import { frames } from './support/sse.ts'

const headers = { authorization: `Bearer ${token}` }
const stops: (() => unknown)[] = []

// At the end and not per test: two tests run at once, and one's end must not stop the other's listener.
afterAll(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function setup(options: Parameters<typeof fakeApp>[0] = {}) {
  const { app, services } = await fakeApp(options)
  const listen = (idleTimeout?: number) => {
    const server = app.listen({
      port: 0,
      hostname: '127.0.0.1',
      ...(idleTimeout === undefined ? {} : { idleTimeout }),
    }).server
    if (!server) throw new Error('no server')
    stops.push(() => app.stop(true))
    return server.url.origin
  }
  const create = (body: string) => services.run(createNote({ body }))
  return { app, services, feed: services.feed, listen, create }
}

async function open(base: string, signal?: AbortSignal) {
  const response = await fetch(`${base}/notes/events`, { headers, ...(signal ? { signal } : {}) })
  return { response, stream: frames(response.body) }
}

test('answers ready, then one frame per new note, in order', async () => {
  const { create, listen } = await setup()
  const { response, stream } = await open(listen())
  expect([response.status, response.headers.get('content-type')]).toEqual([
    200,
    'text/event-stream',
  ])
  expect(await stream.next()).toEqual({ event: 'ready', data: {} })
  const created = []
  for (const body of ['first', 'second', 'third']) created.push(await create(body))
  for (const note of created) {
    expect(await stream.next()).toEqual({
      event: 'note',
      data: { id: note.id, body: note.body, createdAt: note.createdAt.toISOString() },
    })
  }
})

test('a note that did not commit is not announced', async () => {
  const { services, create, listen } = await setup()
  const { stream } = await open(listen())
  await stream.next()
  const failing = Effect.gen(function* () {
    const rows = yield* OutboxStore
    return OutboxStore.of({ ...rows, insert: () => Effect.die(new Error('forced')) })
  })
  const lost = Effect.provideServiceEffect(createNote({ body: 'lost' }), OutboxStore, failing)
  await expect(services.run(lost)).rejects.toThrow('forced')
  await create('kept')
  expect(await stream.next()).toMatchObject({ data: { body: 'kept' } })
})

// Elysia 2.0.0-rc.6 changes when derived values are disposed: this is the pin.
test('a derived value is still usable after the first yield, and released after the last', async () => {
  const { app, listen } = await setup()
  const gate = Promise.withResolvers<void>()
  let released = false
  app
    .derive(() => ({
      resource: {
        read: () => (released ? 'released' : 'held'),
        [Symbol.dispose]() {
          released = true
        },
      },
    }))
    .get('/probe', async function* ({ caller, resource }) {
      yield sse({ data: { caller, resource: resource.read() } })
      await gate.promise
      yield sse({ data: { caller, resource: resource.read() } })
    })
  const response = await fetch(`${listen()}/probe`, { headers })
  const stream = frames(response.body)
  const held = { data: { caller: 'ci', resource: 'held' } }
  expect(await stream.next()).toMatchObject(held)
  expect(released).toBe(false)
  gate.resolve()
  expect(await stream.next()).toMatchObject(held)
  expect(await stream.next()).toBeUndefined()
  await until(() => released, 'the derived value to be released')
})

test('a client that aborts leaves no subscription behind', async () => {
  const { feed, listen } = await setup()
  const base = listen()
  const clients = Array.from({ length: 3 }, () => new AbortController())
  for (const client of clients) await (await open(base, client.signal)).stream.next()
  expect(feed.subscribers()).toBe(3)
  for (const client of clients) client.abort()
  await until(() => feed.subscribers() === 0, 'the subscription to close')
})

test('closing the feed ends open streams, and later ones at once', async () => {
  const { feed, listen } = await setup()
  const base = listen()
  const first = await open(base)
  await first.stream.next()
  feed.close()
  expect(await first.stream.next()).toBeUndefined()
  const late = await open(base)
  expect(await late.stream.next()).toMatchObject({ event: 'ready' })
  expect(await late.stream.next()).toBeUndefined()
  await until(() => feed.subscribers() === 0, 'the subscription to close')
})

// Bun's timer is coarse, so this takes a few seconds; without the route's `server.timeout` the
// connection is cut. No heartbeat, so nothing but the route keeps it open.
test.concurrent('a quiet stream outlives the idle timeout of the listener', async () => {
  const { create, listen } = await setup({ heartbeatMs: 0 })
  const { stream } = await open(listen(1))
  await stream.next()
  await Bun.sleep(5000)
  await create('late')
  expect(await stream.next()).toMatchObject({ data: { body: 'late' } })
}, 20_000)

test.concurrent('an extended listener timeout allows a 12-second handler to finish', async () => {
  const { app, listen } = await setup()
  app.get('/slow', async () => {
    await Bun.sleep(12_000)
    return 'finished'
  })
  const response = await fetch(`${listen(255)}/slow`, { headers })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('finished')
}, 20_000)

test('the first frame is the bytes encodeFrame writes, and a quiet stream sends a heartbeat comment', async () => {
  const { listen } = await setup({ heartbeatMs: 30 })
  const response = await fetch(`${listen()}/notes/events`, { headers })
  const reader = response.body?.getReader()
  if (!reader) throw new Error('no body')
  const text = new TextDecoder()
  expect(text.decode((await reader.read()).value)).toBe(encodeFrame({ event: 'ready', data: {} }))
  expect(text.decode((await reader.read()).value)).toBe(': heartbeat\n\n')
  await reader.cancel()
  // Bun closes a connection that is quiet for 10 s, so the default beat has to come sooner.
  expect(SSE_HEARTBEAT_MS).toBeLessThan(10_000)
})

test('a listener that falls a whole backlog behind is ended, not held in memory', async () => {
  const { feed, create } = await setup()
  const slow = feed.subscribe(new AbortController().signal)
  const notes = []
  for (let n = 0; n <= FEED_BACKLOG; n++) notes.push(await create(`note ${n}`))
  const read: string[] = []
  for await (const note of slow.items) read.push(note.body)
  // It kept the backlog and nothing after it, and its stream is over.
  expect(read).toEqual(notes.slice(0, FEED_BACKLOG).map((note) => note.body))
  slow.close()
})
