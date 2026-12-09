/**
 * A request's program on the runtime, through a real listener: its spans nest under the request span, and a client
 * that leaves interrupts it.
 */
import { SpanKind } from 'basalt-server/telemetry'
import { recordingTelemetry, until } from 'basalt-server/test'
import { afterEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { NoteStore } from '../src/services/notes.ts'
import { fakeApp, TOKEN } from './support/app.ts'

const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const stops: (() => unknown)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function listen(options: Parameters<typeof fakeApp>[0]) {
  const fake = await fakeApp(options)
  const server = fake.app.listen({ port: 0, hostname: '127.0.0.1' }).server
  if (!server) throw new Error('no server')
  stops.push(() => fake.app.stop(true))
  return { ...fake, base: server.url.origin }
}

test('the spans of a request program nest under the request span, one trace', async () => {
  const telemetry = recordingTelemetry()
  try {
    const { base } = await listen({ traced: true })
    const created = await fetch(`${base}/notes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: 'traced' }),
    })
    expect(created.status).toBe(201)
    await until(
      () => telemetry.spans.some((span) => span.kind === SpanKind.SERVER),
      'the request span to end',
    )
  } finally {
    telemetry.stop()
  }
  const request = telemetry.spans.find((span) => span.kind === SpanKind.SERVER)
  const create = telemetry.spans.find((span) => span.name === 'notes.create')
  const queue = telemetry.spans.find((span) => span.name === 'outbox.queue')
  expect(request?.name).toBe('POST /notes')
  expect(create).toMatchObject({ traceId: request?.traceId, parentSpanId: request?.spanId })
  expect(queue).toMatchObject({ traceId: request?.traceId, parentSpanId: create?.spanId })
})

test('a client that leaves interrupts the program of its request, and nothing is reported', async () => {
  const started = Promise.withResolvers<void>()
  const interrupted = Promise.withResolvers<void>()
  const hanging = Layer.succeed(
    NoteStore,
    NoteStore.of({
      insert: () => Effect.void,
      find: () => Effect.succeed(undefined),
      list: () =>
        Effect.andThen(Effect.sync(started.resolve), Effect.never).pipe(
          Effect.onInterrupt(() => Effect.sync(interrupted.resolve)),
        ),
      deleteCreatedBefore: () => Effect.succeed(0),
    }),
  )
  const { base, reported } = await listen({ notes: hanging })
  const client = new AbortController()
  const answer = fetch(`${base}/notes`, { headers, signal: client.signal }).catch(
    (error: unknown) => error,
  )
  await started.promise
  client.abort()
  await interrupted.promise
  expect(await answer).toBeInstanceOf(Error)
  // The program's end is answered with 499 to nobody: no report, no 500.
  await Bun.sleep(50)
  expect(reported).toEqual([])
})
