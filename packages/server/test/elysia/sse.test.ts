import { afterEach, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { encodeFrame, sseResponse, type SseFrame } from '../../src/elysia/index.ts'
import { until } from '../../src/test-kit/index.ts'

const decoder = new TextDecoder()
const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

/** The text of a response body, a chunk at a time. */
function chunks(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('no body')
  return {
    async next() {
      const { value, done } = await reader.read()
      return done ? undefined : decoder.decode(value)
    },
    cancel: () => reader.cancel(),
  }
}

async function* frames(list: SseFrame[]) {
  await Promise.resolve()
  yield* list
}

test('writes event, id, retry and data fields, and JSON for anything but a string', async () => {
  const response = sseResponse(
    () =>
      frames([
        { event: 'note', id: 7, data: { a: 1 } },
        { data: 'one\ntwo' },
        { retry: 500, data: 'x' },
      ]),
    { signal: new AbortController().signal, heartbeatMs: 0 },
  )
  expect([response.headers.get('content-type'), response.headers.get('cache-control')]).toEqual([
    'text/event-stream',
    'no-cache, no-transform',
  ])
  expect(await response.text()).toBe(
    'id: 7\nevent: note\ndata: {"a":1}\n\n' +
      'data: one\ndata: two\n\n' +
      'retry: 500\ndata: x\n\n',
  )
})

test('a frame with no data still has a data line, and a line break in a name is refused', () => {
  expect(encodeFrame({ event: 'ping' })).toBe('event: ping\ndata: \n\n')
  expect(() => encodeFrame({ event: 'a\nb' })).toThrow('an SSE event holds no line break')
  expect(() => encodeFrame({ id: 'a\rb' })).toThrow('an SSE id holds no line break')
})

test('retryMs goes first, once', async () => {
  const response = sseResponse(() => frames([{ data: 1 }]), {
    signal: new AbortController().signal,
    heartbeatMs: 0,
    retryMs: 2500.9,
  })
  expect(await response.text()).toBe('retry: 2500\n\ndata: 1\n\n')
})

test('a quiet generator gets a comment heartbeat, and the frame after it still arrives', async () => {
  const release = Promise.withResolvers<void>()
  const response = sseResponse(
    async function* () {
      await release.promise
      yield { data: 'late' }
    },
    { signal: new AbortController().signal, heartbeatMs: 10 },
  )
  const stream = chunks(response)
  expect(await stream.next()).toBe(': heartbeat\n\n')
  expect(await stream.next()).toBe(': heartbeat\n\n')
  release.resolve()
  let text = ''
  for (let chunk = await stream.next(); chunk !== undefined; chunk = await stream.next()) {
    text += chunk
    if (text.includes('late')) break
  }
  expect(text.replaceAll(': heartbeat\n\n', '')).toBe('data: late\n\n')
  await stream.cancel()
})

test('an aborted request stops the generator and runs its finally block', async () => {
  const controller = new AbortController()
  let cleaned = 0
  let seen: AbortSignal | undefined
  const response = sseResponse(
    async function* (signal) {
      seen = signal
      try {
        yield { data: 'first' }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        yield { data: 'after the abort' }
      } finally {
        cleaned += 1
      }
    },
    { signal: controller.signal, heartbeatMs: 0 },
  )
  const stream = chunks(response)
  expect(await stream.next()).toBe('data: first\n\n')
  controller.abort()
  expect(await until(() => cleaned === 1, 'the finally block')).toBe(true)
  expect(seen?.aborted).toBe(true)
  // No frame is written after the close.
  expect(await stream.next()).toBeUndefined()
})

test('a signal that is already aborted ends the stream before the first frame', async () => {
  let cleaned = false
  const response = sseResponse(
    async function* () {
      try {
        yield { data: 'never' }
      } finally {
        cleaned = true
      }
    },
    { signal: AbortSignal.abort(), heartbeatMs: 0 },
  )
  expect(await response.text()).toBe('')
  // A generator that never started has no finally to run.
  expect(cleaned).toBe(false)
})

test('a reader that cancels runs the finally block of a generator parked at a yield', async () => {
  let cleaned = 0
  const response = sseResponse(
    async function* () {
      try {
        for (let n = 0; ; n += 1) yield { data: n }
      } finally {
        cleaned += 1
      }
    },
    { signal: new AbortController().signal, heartbeatMs: 0 },
  )
  const stream = chunks(response)
  await stream.next()
  await stream.cancel()
  expect(await until(() => cleaned === 1, 'the finally block')).toBe(true)
})

test('a generator that throws errors the stream, and a later abort does nothing', async () => {
  const controller = new AbortController()
  const response = sseResponse(
    async function* () {
      yield { data: 'ok' }
      throw new Error('broken')
    },
    { signal: controller.signal, heartbeatMs: 0 },
  )
  await expect(response.text()).rejects.toThrow('broken')
  controller.abort()
})

test('through a listener: frames in order, then the client leaves and the finally block runs', async () => {
  let cleaned = 0
  const app = new Elysia().get('/events', ({ request }) =>
    sseResponse(
      async function* (signal) {
        try {
          yield { event: 'ready', data: {} }
          for (let n = 1; !signal.aborted; n += 1) {
            yield { event: 'tick', id: n, data: { n } }
            await Bun.sleep(5)
          }
        } finally {
          cleaned += 1
        }
      },
      { signal: request.signal, heartbeatMs: 0 },
    ),
  )
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => app.stop(true))
  const client = new AbortController()
  const response = await fetch(new URL('/events', server.url), { signal: client.signal })
  const stream = chunks(response)
  let text = ''
  while (!text.includes('id: 2')) text += (await stream.next()) ?? ''
  expect(text.startsWith('event: ready\ndata: {}\n\nid: 1\nevent: tick\ndata: {"n":1}\n\n')).toBe(
    true,
  )
  client.abort()
  expect(await until(() => cleaned === 1, 'the finally block')).toBe(true)
})

const fail = () => {
  throw new Error('cleanup failed')
}

test('a finally block that throws on the way out does not break the close', async () => {
  const controller = new AbortController()
  const response = sseResponse(
    async function* () {
      try {
        yield { data: 'one' }
        await new Promise(() => {})
      } finally {
        fail()
      }
    },
    { signal: controller.signal, heartbeatMs: 0 },
  )
  const stream = chunks(response)
  await stream.next()
  await stream.cancel()
})
