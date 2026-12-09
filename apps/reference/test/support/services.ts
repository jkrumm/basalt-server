/**
 * The services on fakes, in a runtime with a TestClock set to `START` and a logger that keeps the lines: what the
 * use case, delivery and route tests run their programs on.
 */
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import { createFeed } from 'basalt-server/elysia'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as TestClock from 'effect/testing/TestClock'
import type { Note } from '../../src/core/notes.ts'
import type { Delivery } from '../../src/core/outbox.ts'
import { noteEvents } from '../../src/http/notes.ts'
import { memoryServices, recordingAttempts, recordingGateway } from '../../src/services/fakes.ts'
import type { NoteStore } from '../../src/services/notes.ts'

export const START = '2026-03-01T10:00:00.000Z'

/** A logger that keeps each line's message, as the process prints it. */
export function keptLines() {
  const lines: string[] = []
  const layer = Logger.layer([
    Logger.make(({ message }) => {
      lines.push(Array.isArray(message) ? message.join(' ') : String(message))
    }),
  ])
  return { lines, layer }
}

export async function fakeServices(
  options: {
    readonly gateway?: (attempt: number) => Delivery
    readonly notes?: Layer.Layer<NoteStore>
    /** Effect spans go to the global OpenTelemetry provider, as in the process */
    readonly traced?: boolean
  } = {},
) {
  const services = memoryServices(options.notes ? { notes: options.notes } : {})
  const gateway = recordingGateway(options.gateway)
  const attempts = recordingAttempts()
  const feed = createFeed<Note>()
  const logged = keptLines()
  const layer = Layer.mergeAll(
    services.layer,
    gateway.layer,
    attempts.layer,
    noteEvents(feed),
  ).pipe(
    Layer.provideMerge(logged.layer),
    Layer.provideMerge(TestClock.layer()),
    Layer.provideMerge(options.traced ? OtelTracer.layerGlobal : Layer.empty),
  )
  const runtime = ManagedRuntime.make(layer)
  const run = <A, E>(program: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
    runtime.runPromise(program)
  await run(TestClock.setTime(Date.parse(START)))
  return {
    ...services,
    gateway,
    attempts,
    feed,
    lines: logged.lines,
    runtime,
    run,
    advance: (ms: number) => run(TestClock.adjust(ms)),
  }
}
