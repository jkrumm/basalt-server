/**
 * An entry for Elysia's AOT build: the app exactly as the process composes it, exported, with nothing started.
 * `AOT_DATABASE_URL` points the services at a listener the test counts connections on.
 */
import { createFeed, parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type { Note } from '../../src/core/notes.ts'
import { createApp } from '../../src/http/app.ts'
import { noteEvents } from '../../src/http/notes.ts'
import { createNoteSockets } from '../../src/http/socket.ts'
import { runner } from 'basalt-server/effect'
import { servicesLayer } from '../../src/services/layer.ts'

const feed = createFeed<Note>()
const runtime = ManagedRuntime.make(
  servicesLayer({
    databaseUrl: process.env['AOT_DATABASE_URL'] ?? '',
    databasePoolMax: 2,
    jobsPoolMax: 2,
    gateway: { url: 'http://127.0.0.1:9', token: 'unused' },
    noteRetentionDays: 30,
  }).pipe(Layer.provideMerge(noteEvents(feed))),
)

export const app = createApp({
  health: createHealth('aot'),
  tokens: parseTokens(`aot:${'0'.repeat(32)}`),
  run: runner(runtime),
  feed,
  sockets: createNoteSockets(feed),
  report: () => {},
})
