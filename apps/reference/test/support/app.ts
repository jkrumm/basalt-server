/** The whole app on fakes: its routes, guard and error answer over a runtime of fake services. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import type * as Layer from 'effect/Layer'
import { createApp } from '../../src/http/app.ts'
import { runner } from '../../src/http/run.ts'
import type { NoteStore } from '../../src/services/notes.ts'
import { fakeServices } from './services.ts'

export const TOKEN = 'a'.repeat(32)

export async function fakeApp(
  options: { readonly notes?: Layer.Layer<NoteStore>; readonly traced?: boolean } = {},
) {
  const services = await fakeServices(options)
  const reported: unknown[] = []
  const health = createHealth('abc')
  const app = createApp({
    health,
    tokens: parseTokens(`ci:${TOKEN}`),
    run: runner(services.runtime),
    feed: services.feed,
    report: (error) => reported.push(error),
  })
  return { app, services, health, reported }
}
