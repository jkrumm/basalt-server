/** The app on fakes, as the OpenAPI document is built from it: no port, no database, no telemetry. */
import { createFeed, parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type { Note } from '../core/notes.ts'
import { memoryServices } from '../services/fakes.ts'
import { createApp } from './app.ts'
import { createNoteSockets } from './socket.ts'
import { noteEvents } from './notes.ts'
import { runner } from 'basalt-server/effect'

/** `report` is the caller's: nothing here prints. */
export function specApp(report: (error: unknown) => void) {
  const feed = createFeed<Note>()
  const runtime = ManagedRuntime.make(
    memoryServices().layer.pipe(Layer.provideMerge(noteEvents(feed))),
  )
  return createApp({
    health: createHealth('spec'),
    tokens: parseTokens(`spec:${'0'.repeat(32)}`),
    run: runner(runtime),
    feed,
    sockets: createNoteSockets(feed),
    report,
  })
}
