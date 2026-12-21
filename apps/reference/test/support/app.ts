/** The whole app on fakes: its routes, guard and error answer over a runtime of fake services. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import type * as Layer from 'effect/Layer'
import { createApp } from '../../src/http/app.ts'
import type { OtlpSender } from '../../src/http/relay.ts'
import { createNoteSockets } from '../../src/http/socket.ts'
import { runner } from 'basalt-server/effect'
import type { NoteStore } from '../../src/services/notes.ts'
import type { Summaries } from '../../src/services/summary.ts'
import { fakeServices } from './services.ts'

export const TOKEN = 'a'.repeat(32)

export async function fakeApp(
  options: {
    readonly notes?: Layer.Layer<NoteStore>
    readonly traced?: boolean
    readonly summaries?: Layer.Layer<Summaries>
    readonly heartbeatMs?: number
    readonly relay?: OtlpSender
    readonly sessionSecret?: string
  } = {},
) {
  const services = await fakeServices(options)
  const sockets = createNoteSockets(services.feed)
  const reported: unknown[] = []
  const health = createHealth('abc')
  const app = createApp({
    health,
    tokens: parseTokens(`ci:${TOKEN}`),
    sessionSecret: options.sessionSecret,
    run: runner(services.runtime),
    feed: services.feed,
    sockets,
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    ...(options.relay ? { relay: options.relay } : {}),
    report: (error) => reported.push(error),
  })
  return { app, services, health, reported, sockets }
}
