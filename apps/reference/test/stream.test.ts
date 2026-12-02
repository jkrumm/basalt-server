/**
 * The event stream through a real listener. A server with such a route moves to a new Elysia candidate
 * only when this file passes on it.
 */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { until } from 'basalt-server/test'
import { afterEach, expect, test } from 'bun:test'
import { sse } from 'elysia'
import { createApp } from '../src/app.ts'
import { NOTE_FEED_BACKLOG } from '../src/app/note-feed.ts'
import { createNote } from '../src/app/notes.ts'
import { fakeNotePorts } from './support/ports.ts'
import { frames } from './support/sse.ts'

const token = 'a'.repeat(32)
const headers = { authorization: `Bearer ${token}` }
const stops: (() => unknown)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

function setup() {
  const notes = fakeNotePorts()
  const app = createApp({
    health: createHealth('abc'),
    tokens: parseTokens(`ci:${token}`),
    notes,
    report: () => {},
  })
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
  return { app, notes, listen }
}

async function open(base: string, signal?: AbortSignal) {
  const response = await fetch(`${base}/notes/events`, { headers, ...(signal ? { signal } : {}) })
  return { response, stream: frames(response.body) }
}

test('answers ready, then one frame per new note, in order', async () => {
  const { notes, listen } = setup()
  const { response, stream } = await open(listen())
  expect([response.status, response.headers.get('content-type')]).toEqual([
    200,
    'text/event-stream',
  ])
  expect(await stream.next()).toEqual({ event: 'ready', data: {} })
  const created = []
  for (const body of ['first', 'second', 'third']) created.push(await createNote(notes, { body }))
  for (const note of created) {
    expect(await stream.next()).toEqual({
      event: 'note',
      data: { id: note.id, body: note.body, createdAt: note.createdAt.toISOString() },
    })
  }
})

test('a note that did not commit is not announced', async () => {
  const { notes, listen } = setup()
  const { stream } = await open(listen())
  await stream.next()
  const failing = {
    ...notes,
    outbox: { ...notes.outbox, insert: () => Promise.reject(new Error('forced')) },
  }
  expect(createNote(failing, { body: 'lost' })).rejects.toThrow('forced')
  await createNote(notes, { body: 'kept' })
  expect(await stream.next()).toMatchObject({ data: { body: 'kept' } })
})

// Elysia 2.0.0-rc.6 changes when derived values are disposed: this is the pin.
test('a derived value is still usable after the first yield, and released after the last', async () => {
  const { app, listen } = setup()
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
  const { notes, listen } = setup()
  const base = listen()
  const clients = Array.from({ length: 3 }, () => new AbortController())
  for (const client of clients) await (await open(base, client.signal)).stream.next()
  expect(notes.feed.subscribers()).toBe(3)
  for (const client of clients) client.abort()
  await until(() => notes.feed.subscribers() === 0, 'the subscription to close')
})

test('closing the feed ends open streams, and later ones at once', async () => {
  const { notes, listen } = setup()
  const base = listen()
  const first = await open(base)
  await first.stream.next()
  notes.feed.close()
  expect(await first.stream.next()).toBeUndefined()
  const late = await open(base)
  expect(await late.stream.next()).toMatchObject({ event: 'ready' })
  expect(await late.stream.next()).toBeUndefined()
  await until(() => notes.feed.subscribers() === 0, 'the subscription to close')
})

test('a listener that falls behind is ended after its backlog', async () => {
  const { feed } = fakeNotePorts()
  const subscription = feed.subscribe(new AbortController().signal)
  const note = { id: crypto.randomUUID(), body: 'x', createdAt: new Date(0) }
  for (let n = 0; n < NOTE_FEED_BACKLOG + 5; n += 1) feed.publish(note)
  expect(await Array.fromAsync(subscription.notes)).toHaveLength(NOTE_FEED_BACKLOG)
  subscription.close()
  expect(feed.subscribers()).toBe(0)
})

// `for await` cancels its stream on an early exit, as when the generator is returned at a `yield`.
test('a reader that stopped early can still be published to and closed', async () => {
  const { feed } = fakeNotePorts()
  const subscription = feed.subscribe(new AbortController().signal)
  await subscription.notes.cancel()
  const note = { id: crypto.randomUUID(), body: 'x', createdAt: new Date(0) }
  expect(() => feed.publish(note)).not.toThrow()
  expect(() => subscription.close()).not.toThrow()
  expect(feed.subscribers()).toBe(0)
})

test('a signal that already aborted gives an ended subscription', async () => {
  const { feed } = fakeNotePorts()
  const subscription = feed.subscribe(AbortSignal.abort())
  expect(await Array.fromAsync(subscription.notes)).toEqual([])
  subscription.close()
})

// Bun's timer is coarse, so this takes a few seconds; without the route's `server.timeout` the
// connection is cut.
test('a quiet stream outlives the idle timeout of the listener', async () => {
  const { notes, listen } = setup()
  const { stream } = await open(listen(1))
  await stream.next()
  await Bun.sleep(5000)
  await createNote(notes, { body: 'late' })
  expect(await stream.next()).toMatchObject({ data: { body: 'late' } })
}, 20_000)

test('an extended listener timeout allows a 12-second handler to finish', async () => {
  const { app, listen } = setup()
  app.get('/slow', async () => {
    await Bun.sleep(12_000)
    return 'finished'
  })
  const response = await fetch(`${listen(255)}/slow`, { headers })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('finished')
}, 20_000)
