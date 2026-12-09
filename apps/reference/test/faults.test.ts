/**
 * Faults the servers met, on the app's routes: a fan-out whose first failure must stop its siblings, and a client that
 * leaves while its request waits on an upstream. Each asserts what the request answered and what the spans say.
 */
import { ClientGone, runner } from 'basalt-server/effect'
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from 'basalt-server/telemetry'
import { recordingTelemetry, until } from 'basalt-server/test'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { recordingSummaries } from '../src/services/fakes.ts'
import { createNote } from '../src/services/notes.ts'
import { httpSummaries, SummaryUnavailable } from '../src/services/summary.ts'
import { fakeApp, TOKEN } from './support/app.ts'

const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const stops: (() => unknown)[] = []
let telemetry: ReturnType<typeof recordingTelemetry>

beforeEach(() => {
  telemetry = recordingTelemetry()
})

afterEach(async () => {
  telemetry.stop()
  for (const stop of stops.splice(0)) await stop()
})

const post = (
  app: { handle(request: Request): Response | Promise<Response> },
  path: string,
  body: unknown,
) =>
  app.handle(
    new Request(`http://localhost${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
  )

/** A summary service that answers `bad` at once and keeps every other request waiting, until it is interrupted. */
function failingFirst() {
  const interrupted: string[] = []
  const summaries = recordingSummaries((request) =>
    request.text === 'bad'
      ? Effect.fail(new SummaryUnavailable({ reason: 'upstream_error' }))
      : Effect.never.pipe(
          Effect.onInterrupt(() => Effect.sync(() => interrupted.push(request.text))),
        ),
  )
  return { summaries, interrupted }
}

test('the first typed failure of a fan-out interrupts its siblings, and nothing waits for them', async () => {
  const { summaries, interrupted } = failingFirst()
  const { app, services } = await fakeApp({ summaries: summaries.layer, traced: true })
  const ids: string[] = []
  for (const body of ['slow-1', 'slow-2', 'bad'])
    ids.push((await services.run(createNote({ body }))).id)

  const response = await post(app, '/notes/summaries', { ids })

  // The clock never moved: the siblings would have waited for ever, so the answer came from the failure alone.
  expect([response.status, await response.json()]).toEqual([
    503,
    {
      type: 'summary_unavailable',
      title: 'Service Unavailable',
      status: 503,
      detail: 'The summary service cannot answer now.',
    },
  ])
  expect(summaries.asked.map((request) => request.text).toSorted()).toEqual([
    'bad',
    'slow-1',
    'slow-2',
  ])
  expect(interrupted.toSorted()).toEqual(['slow-1', 'slow-2'])

  // One span per note under the fan-out's own: the failed one ends in error, the siblings are marked interrupted.
  const fanOut = telemetry.spans.find((span) => span.name === 'notes.summarize_many')
  const each = telemetry.spans.filter((span) => span.name === 'notes.summarize')
  expect(each).toHaveLength(3)
  expect(each.every((span) => span.parentSpanId === fanOut?.spanId)).toBe(true)
  expect(each.filter((span) => span.status.code === SpanStatusCode.ERROR)).toHaveLength(1)
  expect(each.filter((span) => span.attributes['effect.fiber.interrupted'] === true)).toHaveLength(
    2,
  )
  expect(fanOut?.status.code).toBe(SpanStatusCode.ERROR)
})

test('a note that does not exist stops the fan-out the same way, as a 404', async () => {
  const { summaries, interrupted } = failingFirst()
  const { app, services } = await fakeApp({ summaries: summaries.layer })
  const kept = (await services.run(createNote({ body: 'slow' }))).id

  const response = await post(app, '/notes/summaries', {
    ids: [kept, '00000000-0000-4000-8000-0000000000ff'],
  })

  expect(response.status).toBe(404)
  expect(((await response.json()) as { type: string }).type).toBe('note_not_found')
  expect(interrupted).toEqual(['slow'])
})

/** A summary upstream on a free port whose requests wait until the caller cancels them. */
function holdingUpstream() {
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      started.resolve()
      return new Promise<Response>(() => {
        request.signal.addEventListener('abort', () => cancelled.resolve())
      })
    },
  })
  stops.push(() => server.stop(true))
  return { url: server.url.origin, started: started.promise, cancelled: cancelled.promise }
}

test('a client that leaves interrupts the running effect, and the request to the upstream is cancelled', async () => {
  const upstream = holdingUpstream()
  const { app, services, reported } = await fakeApp({
    summaries: httpSummaries({ url: upstream.url, token: 'summary-token' }),
    traced: true,
  })
  const server = app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => app.stop(true))
  const note = await services.run(createNote({ body: 'waiting' }))

  const client = new AbortController()
  const answer = fetch(`${server.url.origin}/notes/${note.id}/summary`, {
    method: 'POST',
    headers,
    signal: client.signal,
  }).catch((error: unknown) => error)
  await upstream.started
  client.abort()

  // The cancel reaches the upstream: the fiber was interrupted, and its fetch with it.
  await upstream.cancelled
  expect(await answer).toBeInstanceOf(Error)
  const request = await until(
    () => telemetry.spans.find((span) => span.name === 'summary.request'),
    'the summary span to end',
  )
  expect(request.attributes['effect.fiber.interrupted']).toBe(true)
  // The end is a 499 to nobody: not a failure to report.
  expect(reported).toEqual([])
})

test('the runner turns an interrupted program into ClientGone', async () => {
  const runtime = ManagedRuntime.make(Layer.empty)
  try {
    const gone = new Request('http://localhost/', { signal: AbortSignal.abort() })
    await expect(runner(runtime)(Effect.never, gone)).rejects.toBeInstanceOf(ClientGone)
  } finally {
    await runtime.dispose()
  }
})

test('a trace that arrives with a request continues into the call to the upstream', async () => {
  const seen: (string | null)[] = []
  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      seen.push(request.headers.get('traceparent'))
      return Response.json({ summary: 'short' })
    },
  })
  stops.push(() => upstream.stop(true))
  const { app, services } = await fakeApp({
    summaries: httpSummaries({ url: upstream.url.origin, token: 'summary-token' }),
    traced: true,
  })
  const note = await services.run(createNote({ body: 'traced' }))

  // The caller's own span, as a page or another service would have started it.
  const caller = trace.getTracer('test').startSpan('caller')
  const carrier: Record<string, string> = {}
  propagation.inject(trace.setSpan(context.active(), caller), carrier)
  const response = await app.handle(
    new Request(`http://localhost/notes/${note.id}/summary`, {
      method: 'POST',
      headers: { ...headers, ...carrier },
    }),
  )
  caller.end()
  expect(response.status).toBe(200)

  const sent = trace.getSpanContext(
    propagation.extract(ROOT_CONTEXT, { traceparent: seen[0] ?? '' }),
  )
  const server = telemetry.spans.find((span) => span.kind === SpanKind.SERVER)
  const client = telemetry.spans.find((span) => span.name === 'POST')
  // One trace from the caller through the request to the upstream, the last hop under the client span.
  expect(server?.traceId).toBe(caller.spanContext().traceId)
  expect(sent?.traceId).toBe(caller.spanContext().traceId)
  expect(sent?.spanId).toBe(client?.spanId)
})
