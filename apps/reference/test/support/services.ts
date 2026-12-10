/**
 * The services on fakes, in a runtime with a TestClock set to `START` and a logger that keeps the lines: what the
 * use case, delivery and route tests run their programs on.
 */
import { tracingLayer } from 'basalt-server/effect/tracing'
import { createFeed } from 'basalt-server/elysia'
import { testRuntime } from 'basalt-server/test/effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import type { Note } from '../../src/core/notes.ts'
import type { Delivery } from '../../src/core/outbox.ts'
import { noteEvents } from '../../src/http/notes.ts'
import { memoryServices, recordingAttempts, recordingGateway } from '../../src/services/fakes.ts'
import type { NoteStore } from '../../src/services/notes.ts'
import type { Summaries } from '../../src/services/summary.ts'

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
    /** replaces the summary service, for a test that scripts what it answers */
    readonly summaries?: Layer.Layer<Summaries>
    /** Effect spans go to the global OpenTelemetry provider, as in the process */
    readonly traced?: boolean
  } = {},
) {
  const services = memoryServices({
    ...(options.notes ? { notes: options.notes } : {}),
    ...(options.summaries ? { summaries: options.summaries } : {}),
  })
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
    Layer.provideMerge(options.traced ? tracingLayer : Layer.empty),
  )
  const { runtime, run, advance } = await testRuntime(layer, { start: START })
  return {
    ...services,
    gateway,
    attempts,
    feed,
    lines: logged.lines,
    runtime,
    run,
    advance,
  }
}
