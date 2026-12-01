/** The process shape: the real entry file against a private cluster, from boot to exit. */
import { freePort, startTestDatabase, until, type TestDatabase } from 'basalt-server/test'
import { DRAIN_DEADLINE_MS } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { frames } from './support/sse.ts'

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const token = 'a'.repeat(32)

let database: TestDatabase
const children: Bun.Subprocess[] = []

beforeAll(async () => {
  database = await startTestDatabase()
}, 60_000)

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL')
  await database?.stop()
})

/** Only what is listed reaches the process: no variable of the host's. */
function start(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, ENTRY], {
    env: { PORT: '0', API_TOKENS: `ci:${token}`, GIT_SHA: 'smoke', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  children.push(child)
  return child
}

/**
 * Reads stdout up to the line about the schedule, which follows the one that says where the process
 * listens; `boot` is everything up to there.
 */
async function listening(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let seen = ''
  for await (const chunk of stream) {
    seen += decoder.decode(chunk, { stream: true })
    const url = /listening on (\S+)[^]*\nretention[^\n]*\n/.exec(seen)?.[1]
    if (url) return { base: url, boot: seen }
  }
  throw new Error(`the process ended before it listened: ${seen}`)
}

/** The first answer of `/health` that is not a 200: the drain has begun. */
const drainingAnswer = (base: string) =>
  until(async () => {
    const response = await fetch(`${base}/health`, { headers: { connection: 'close' } })
    return response.status === 200 ? undefined : response
  }, 'the drain to begin')

test('boots, serves each route group and exits 0 on SIGTERM', async () => {
  const child = start({ DATABASE_URL: database.url, NOTE_RETENTION_DAYS: '30' })
  const { base, boot } = await listening(child.stdout)
  expect(boot.split('\n').filter((line) => line.startsWith('delivery'))).toEqual([
    'delivery is off: EMAIL_GATEWAY_URL is unset, outbox rows stay pending',
  ])

  expect(boot).toMatch(/\nretention: scheduled, next run \d{4}-\d{2}-\d{2}T0[12]:00:00\.000Z\n/)

  const health = await fetch(`${base}/health`)
  expect([health.status, await health.json()]).toEqual([
    200,
    { status: 'ok', version: 'smoke', reasons: [] },
  ])

  expect((await fetch(`${base}/notes`)).status).toBe(401)

  const authorization = `Bearer ${token}`
  const created = await fetch(`${base}/notes`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'from the smoke' }),
  })
  expect(created.status).toBe(201)
  const note = z.looseObject({ id: z.uuid() }).parse(await created.json())
  const read = await fetch(`${base}/notes/${note.id}`, { headers: { authorization } })
  expect([read.status, await read.json()]).toEqual([200, note])

  const spec = await fetch(`${base}/openapi.json`, { headers: { authorization } })
  expect(await spec.json()).toMatchObject({ openapi: '3.1.2' })

  const client = new AbortController()
  const events = await fetch(`${base}/notes/events`, {
    headers: { authorization },
    signal: client.signal,
  })
  expect(await frames(events.body).next()).toEqual({ event: 'ready', data: {} })
  client.abort()

  const stopped = performance.now()
  child.kill('SIGTERM')
  expect(await child.exited).toBe(0)
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect(await new Response(child.stderr).text()).toBe('')
}, 60_000)

test('a drain with an open stream ends the stream and exits 0', async () => {
  const child = start({ DATABASE_URL: cluster.url })
  const { base } = await listening(child.stdout)
  const events = await fetch(`${base}/notes/events`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const stream = frames(events.body)
  expect(await stream.next()).toMatchObject({ event: 'ready' })
  const stopped = performance.now()
  child.kill('SIGTERM')
  expect(await stream.next()).toBeUndefined()
  // A stream left open would hold the listener to the deadline, which exits 1.
  expect(await child.exited).toBe(0)
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect(await new Response(child.stderr).text()).toBe('')
}, 60_000)

// The request in flight makes the listener step slow, and the listener stays open for it.
test('while a request in flight drains, /health answers 503, and it is answered before the exit', async () => {
  const child = start({ DATABASE_URL: database.url })
  const base = new URL((await listening(child.stdout)).base)
  const body = JSON.stringify({ body: 'in flight' })
  let answered = ''
  const seen = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const socket = await Bun.connect({
    hostname: base.hostname,
    port: Number(base.port),
    socket: {
      data(_socket, data) {
        answered += data.toString()
        seen.resolve()
      },
      close: () => closed.resolve(),
    },
  })
  // The server says "continue" once it holds the request: from then on it is in flight.
  socket.write(
    [
      'POST /notes HTTP/1.1',
      `Host: ${base.host}`,
      `Authorization: Bearer ${token}`,
      'Content-Type: application/json',
      `Content-Length: ${body.length}`,
      'Expect: 100-continue',
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  )
  await seen.promise
  child.kill('SIGTERM')
  const draining = await drainingAnswer(base.origin)
  expect([draining.status, await draining.json()]).toEqual([
    503,
    { status: 'draining', version: 'smoke', reasons: [] },
  ])
  socket.write(body)
  expect(await child.exited).toBe(0)
  await closed.promise
  expect(answered).toContain('201 Created')
}, 60_000)

test('a taken port fails the listen step', async () => {
  const holder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  try {
    const child = start({ DATABASE_URL: database.url, PORT: String(holder.port) })
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(code).not.toBe(0)
    expect(stderr).toStartWith('boot failed at "listen": ')
  } finally {
    await holder.stop(true)
  }
}, 60_000)

test.each<[string, Record<string, string>]>([
  ['env', { API_TOKENS: 'ci:short' }],
  ['migrate', {}],
])(
  'a failed %s step prints one line and exits non-zero',
  async (step, env) => {
    // Nothing listens on a port that was free a moment ago.
    const unreachable = `postgres://postgres@127.0.0.1:${await freePort()}/postgres`
    const child = start({ DATABASE_URL: unreachable, ...env })
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(code).not.toBe(0)
    expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    expect(stderr).toStartWith(`boot failed at "${step}": `)
  },
  60_000,
)
