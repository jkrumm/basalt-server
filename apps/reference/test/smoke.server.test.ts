/** The process shape: the real entry file against a test database, from boot to exit. */
import {
  freePort,
  runServerProcess,
  startServerProcess,
  startTestDatabase,
  until,
  type ServerProcess,
  type TestDatabase,
} from 'basalt-server/test'
import { DRAIN_DEADLINE_MS } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { frames } from './support/sse.ts'

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const token = 'a'.repeat(32)

let database: TestDatabase
const servers: ServerProcess[] = []

beforeAll(async () => {
  database = await startTestDatabase()
}, 60_000)

afterAll(async () => {
  for (const server of servers) server.kill()
  await database?.stop()
})

/** Only what is listed reaches the process: no variable of the host's. */
const entry = (env: Record<string, string>) => ({
  entry: ENTRY,
  env: { API_TOKENS: `ci:${token}`, GIT_SHA: 'smoke', ...env },
})

async function start(env: Record<string, string>) {
  const server = await startServerProcess(entry(env))
  servers.push(server)
  return server
}

/** The first answer of `/health` that is not a 200: the drain has begun. */
const drainingAnswer = (server: ServerProcess) =>
  until(async () => {
    const response = await server.health()
    return response.status === 200 ? undefined : response
  }, 'the drain to begin')

test('boots, serves each route group and exits 0 on SIGTERM', async () => {
  let shipped = ''
  const collector = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      // Protobuf carries string bodies as they are.
      const body = await request.text()
      if (new URL(request.url).pathname === '/v1/logs') shipped += body
      return new Response()
    },
  })
  const server = await start({
    DATABASE_URL: database.url,
    NOTE_RETENTION_DAYS: '30',
    OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.href,
  })
  const { base } = server
  const boot = server.output().stdout
  expect(boot).toContain(`listening on ${base} `)
  expect(boot.split('\n').filter((line) => line.startsWith('delivery'))).toEqual([
    'delivery is off: EMAIL_GATEWAY_URL is unset, outbox rows stay pending',
  ])

  expect(boot).toMatch(/\nretention: scheduled, next run \d{4}-\d{2}-\d{2}T0[12]:00:00\.000Z\n/)

  const health = await server.health()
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
  const exit = await server.stop()
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect([exit.code, exit.stderr]).toEqual([0, ''])
  // The runtime's release is a drain step of its own: the job workers, the schedule and the pool, in reverse.
  expect(exit.stdout).toMatch(/\neffect runtime: disposed in \d+ ms\n/)
  expect(exit.stdout).toContain('drained in')
  // An Effect log line of the layer's build left as a log record too, beside the process's own line above.
  expect(shipped).toContain('delivery is off')
  await collector.stop(true)
}, 60_000)

test('a drain with an open stream ends the stream and exits 0', async () => {
  const server = await start({ DATABASE_URL: database.url })
  const events = await fetch(`${server.base}/notes/events`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const stream = frames(events.body)
  expect(await stream.next()).toMatchObject({ event: 'ready' })
  const stopped = performance.now()
  const exited = server.stop()
  expect(await stream.next()).toBeUndefined()
  // A stream left open would hold the listener to the deadline, which exits 1.
  const exit = await exited
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect([exit.code, exit.stderr]).toEqual([0, ''])
}, 60_000)

// The request in flight makes the listener step slow, and the listener stays open for it.
test('while a request in flight drains, /health answers 503, and it is answered before the exit', async () => {
  const server = await start({ DATABASE_URL: database.url })
  const base = new URL(server.base)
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
  const exited = server.stop()
  const draining = await drainingAnswer(server)
  expect([draining.status, await draining.json()]).toEqual([
    503,
    { status: 'draining', version: 'smoke', reasons: [] },
  ])
  socket.write(body)
  expect((await exited).code).toBe(0)
  await closed.promise
  expect(answered).toContain('201 Created')
}, 60_000)

test('a taken port fails the listen step', async () => {
  const holder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  try {
    const { code, stderr } = await runServerProcess({
      ...entry({ DATABASE_URL: database.url }),
      ...(holder.port === undefined ? {} : { port: holder.port }),
    })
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
    const { code, stderr } = await runServerProcess(entry({ DATABASE_URL: unreachable, ...env }))
    expect(code).not.toBe(0)
    expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    expect(stderr).toStartWith(`boot failed at "${step}": `)
  },
  60_000,
)
