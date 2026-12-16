/**
 * Faults of the process and of the database, against a real Postgres: it stops under load and starts again, and the
 * process is told to stop while a request, a stream and a socket are open.
 */
import { createFeed, parseTokens, PROBLEM_TYPE } from 'basalt-server/elysia'
import { runner } from 'basalt-server/effect'
import { Db } from 'basalt-server/effect/db'
import { createHealth, DRAIN_CLOSE_CODE, DRAIN_DEADLINE_MS } from 'basalt-server/lifecycle'
import { SpanKind, SpanStatusCode } from 'basalt-server/telemetry'
import {
  recordingTelemetry,
  startServerProcess,
  startTestCluster,
  startTestDatabase,
  until,
  type ServerProcess,
  type TestCluster,
  type TestDatabase,
} from 'basalt-server/test'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { fileURLToPath } from 'node:url'
import type { Note } from '../src/core/notes.ts'
import { createApp, listenOptions } from '../src/http/app.ts'
import { noteEvents } from '../src/http/notes.ts'
import { createNoteSockets } from '../src/http/socket.ts'
import { migrateOnStart } from '../src/services/db.ts'
import { servicesLayer } from '../src/services/layer.ts'
import { DATABASE_REASON } from '../src/services/probe.ts'
import { outbox } from '../src/services/schema.ts'
import { frames } from './support/sse.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))
const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const token = 'a'.repeat(32)
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop()
})

/** A service on a free port that answers each request when the test lets it, and keeps what it was sent. */
function gate(answer: () => Response) {
  const arrived: { key: string | null; path: string }[] = []
  const waiting: (() => void)[] = []
  let held = true
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      arrived.push({
        key: request.headers.get('idempotency-key'),
        path: new URL(request.url).pathname,
      })
      if (held) await new Promise<void>((resolve) => waiting.push(resolve))
      return answer()
    },
  })
  stops.push(() => server.stop(true))
  return {
    url: server.url.origin,
    arrived,
    /** answers what is waiting, and everything after it at once */
    release() {
      held = false
      for (const resolve of waiting.splice(0)) resolve()
    },
  }
}

// -- SIGTERM with a request, a stream and a socket open -------------------------------------------------------------

let database: TestDatabase
const servers: ServerProcess[] = []
beforeAll(async () => {
  database = await startTestDatabase()
}, 60_000)
afterAll(async () => {
  for (const server of servers) server.kill()
  await database?.stop()
})

async function start(env: Record<string, string> = {}) {
  const server = await startServerProcess({
    entry: ENTRY,
    env: { API_TOKENS: `ci:${token}`, GIT_SHA: 'faults', DATABASE_URL: database.url, ...env },
  })
  servers.push(server)
  return server
}

test('SIGTERM mid-request: the request in flight is answered, /health says draining, and the exit is clean inside the deadline', async () => {
  const summary = gate(() => Response.json({ summary: 'short' }))
  const server = await start({ SUMMARY_URL: summary.url, SUMMARY_TOKEN: 'summary-token' })
  const created = await fetch(`${server.base}/notes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: 'a long note, to be summarized' }),
  })
  const { id } = (await created.json()) as { id: string }

  const inFlight = fetch(`${server.base}/notes/${id}/summary`, { method: 'POST', headers })
  await until(() => summary.arrived.length === 1, 'the request to reach the summary service')

  const stopped = performance.now()
  const exited = server.stop()
  const draining = await until(async () => {
    const response = await server.health()
    return response.status === 200 ? undefined : response
  }, 'the drain to begin')
  expect([draining.status, ((await draining.json()) as { status: string }).status]).toEqual([
    503,
    'draining',
  ])

  summary.release()
  const answer = await inFlight
  expect([answer.status, await answer.json()]).toEqual([200, { id, summary: 'short' }])
  const exit = await exited
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect([exit.code, exit.stderr]).toEqual([0, ''])
}, 60_000)

test('SIGTERM mid-stream: the socket closes with the drain code, the event stream ends, and the exit is clean', async () => {
  const server = await start()
  const events = await fetch(`${server.base}/notes/events`, { headers })
  const stream = frames(events.body)
  expect(await stream.next()).toMatchObject({ event: 'ready' })

  const socket = new WebSocket(`${server.base.replace('http', 'ws')}/notes/socket`, { headers })
  const received: unknown[] = []
  socket.addEventListener('message', (message) => received.push(JSON.parse(String(message.data))))
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event.code))
  })
  await until(() => received.length === 1, 'the socket to say ready')
  expect(received).toEqual([{ event: 'ready', data: {} }])
  const note = await fetch(`${server.base}/notes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: 'to both' }),
  })
  expect(note.status).toBe(201)
  await until(() => received.length === 2, 'the socket to receive the note')
  expect(await stream.next()).toMatchObject({ event: 'note' })

  const stopped = performance.now()
  const exited = server.stop()
  expect(await closed).toBe(DRAIN_CLOSE_CODE)
  expect(await stream.next()).toBeUndefined()
  const exit = await exited
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect([exit.code, exit.stderr]).toEqual([0, ''])
}, 60_000)

// -- Postgres stops under load and starts again ----------------------------------------------------------------------

let cluster: TestCluster
beforeAll(async () => {
  cluster = await startTestCluster()
}, 60_000)
afterAll(async () => {
  await cluster?.stop()
})

test('Postgres stops under load: requests answer 503 problems and /health degrades, then all recovers with no lost job', async () => {
  await Effect.runPromise(migrateOnStart(cluster.url, MIGRATIONS))
  const telemetry = recordingTelemetry()
  stops.push(() => telemetry.stop())
  // The outbox's gateway holds its answer, so the delivery job is in flight when the database goes.
  const email = gate(() => new Response(null, { status: 202 }))

  const feed = createFeed<Note>()
  const health = createHealth('outage')
  const runtime = ManagedRuntime.make(
    servicesLayer({
      databaseUrl: cluster.url,
      databasePoolMax: 2,
      jobsPoolMax: 2,
      gateway: { url: email.url, token: 'gateway-token' },
      health,
      probeEvery: '50 millis',
      jobsTiming: { pollSeconds: 0.5 },
    }).pipe(Layer.provideMerge(noteEvents(feed))),
  )
  stops.push(() => runtime.dispose())
  await runtime.context()
  const sockets = createNoteSockets(feed)
  const app = createApp({
    health,
    tokens: parseTokens(`ci:${token}`),
    run: runner(runtime),
    feed,
    sockets,
    report: (error) => {
      throw new Error(`an outage is no defect to report: ${String(error)}`)
    },
  })
  const listening = app.listen({ port: 0, hostname: '127.0.0.1', ...listenOptions(sockets) }).server
  if (!listening) throw new Error('no server')
  stops.push(() => app.stop(true))
  const base = listening.url.origin
  const call = (path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  expect((await call('/notes', { body: 'before the outage' })).status).toBe(201)
  await until(() => email.arrived.length === 1, 'the delivery job to reach the gateway')

  // Load: a read every few milliseconds, from now on, whatever the database does.
  const seen: { status: number; type: string | null; retryAfter: string | null }[] = []
  const loading = { on: true }
  const load = (async () => {
    while (loading.on) {
      const response = await call('/notes').catch(() => undefined)
      if (response) {
        const type =
          response.status === 200 ? null : ((await response.json()) as { type: string }).type
        seen.push({
          status: response.status,
          type,
          retryAfter: response.headers.get('retry-after'),
        })
      }
      await Bun.sleep(5)
    }
  })()
  await until(() => seen.some((answer) => answer.status === 200), 'the first answer under load')

  await cluster.halt()
  const refused = await until(
    () => seen.find((answer) => answer.status === 503),
    'a 503 while Postgres is away',
  )
  expect(refused).toEqual({ status: 503, type: 'database_unavailable', retryAfter: '1' })
  // A write fails whole, with the same document: nothing is half made.
  const write = await call('/notes', { body: 'during the outage' })
  expect([write.status, write.headers.get('content-type')]).toEqual([503, PROBLEM_TYPE])
  expect(((await write.json()) as { type: string }).type).toBe('database_unavailable')
  await until(
    () => JSON.stringify(health.report().reasons) === JSON.stringify([DATABASE_REASON]),
    'the health report to name the database',
  )
  expect(health.report().status).toBe('degraded')

  await cluster.resume()
  const marker = seen.length
  await until(
    () => seen.slice(marker).some((answer) => answer.status === 200),
    'a 200 after Postgres is back',
    30_000,
  )
  await until(() => health.report().status === 'ok', 'the health report to clear')
  loading.on = false
  await load
  // Only the two answers a client can act on: the data, or "try again".
  expect(new Set(seen.map((answer) => answer.status))).toEqual(new Set([200, 503]))

  // The job that was in flight when the database went is still there: it ends when the gateway answers.
  email.release()
  const rowOf = () => runtime.runPromise(Db.use((db) => db.select().from(outbox)))
  await until(
    async () => (await rowOf()).every((row) => row.status === 'delivered'),
    'the row to be delivered',
    15_000,
  )
  expect(await rowOf()).toHaveLength(1)

  // And the service takes new work: a second note is stored, queued and delivered.
  expect((await call('/notes', { body: 'after the outage' })).status).toBe(201)
  await until(
    async () =>
      (await rowOf()).length === 2 && (await rowOf()).every((row) => row.status === 'delivered'),
    'the second row',
    15_000,
  )
  expect(new Set(email.arrived.map((message) => message.key)).size).toBe(2)

  // The spans tell it: the server span of a refused request is an error with the 503 on it.
  const refusedSpans = telemetry.spans.filter(
    (span) => span.kind === SpanKind.SERVER && span.attributes['http.response.status_code'] === 503,
  )
  expect(refusedSpans.length).toBeGreaterThan(0)
  expect(refusedSpans.every((span) => span.status.code === SpanStatusCode.ERROR)).toBe(true)
  const jobSpans = telemetry.spans.filter((span) => span.name === 'outbox.deliver')
  expect(jobSpans.every((span) => span.kind === SpanKind.CONSUMER)).toBe(true)

  // The probe ran every 50 ms through all of this and left no span: at 5 s each tick would be a root trace.
  const queries = telemetry.spans.flatMap((span) => span.attributes['db.query.text'] ?? [])
  expect(queries.length).toBeGreaterThan(0)
  expect(queries.filter((text) => text === 'SELECT 1')).toEqual([])
}, 90_000)
