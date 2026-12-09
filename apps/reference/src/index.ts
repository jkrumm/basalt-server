/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, migrate, runtime, listen. The
 * services are one layer in one ManagedRuntime; the drain is the event streams, the listener, the runtime (it
 * releases what the layer acquired, in reverse), then the telemetry flush. Signals, the deadline and the exit are
 * `basalt-server/lifecycle`'s.
 */
import { createFeed } from 'basalt-server/elysia'
import { createLifecycle, drainListener, errorLine } from 'basalt-server/lifecycle'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { fileURLToPath } from 'node:url'
import { parseEnv } from './core/env.ts'
import type { Note } from './core/notes.ts'
import { createApp } from './http/app.ts'
import { noteEvents } from './http/notes.ts'
import { runner } from './http/run.ts'
import { migrateOnStart } from './services/db.ts'
import { servicesLayer } from './services/layer.ts'
import { startAppTelemetry } from './telemetry.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))

/** Effect's log lines as the process prints its own: the message alone, failures on stderr. */
const lines = Logger.make(({ message, logLevel }) => {
  const text = Array.isArray(message) ? message.join(' ') : String(message)
  if (logLevel === 'Error' || logLevel === 'Fatal') console.error(text)
  else console.log(text)
})

const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('env', () => parseEnv(process.env))
const telemetry = await lifecycle.boot('telemetry', () => startAppTelemetry(env))
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
await lifecycle.boot('migrate', () =>
  Effect.runPromise(migrateOnStart(env.databaseUrl, MIGRATIONS)),
)

const feed = createFeed<Note>()
const runtime = ManagedRuntime.make(
  servicesLayer(env).pipe(
    Layer.provideMerge(noteEvents(feed)),
    Layer.provideMerge(Logger.layer([lines])),
  ),
)
let stopListener: (() => Promise<void>) | undefined

// In drain order. The event streams end first, as the listener waits for them. The telemetry flush is last, so
// it still sends what the steps before it recorded.
lifecycle.onDrain('event streams', async () => feed.close())
lifecycle.onDrain('listener', () => stopListener?.())
lifecycle.onDrain('effect runtime', async () => {
  const began = performance.now()
  await runtime.dispose()
  console.log(`effect runtime: disposed in ${Math.round(performance.now() - began)} ms`)
})

// A drain during the build disposes the runtime, which interrupts the build: that is no boot failure.
await lifecycle.boot('runtime', () =>
  runtime.context().then(
    () => undefined,
    (error: unknown) => {
      if (lifecycle.health.report().status === 'draining') return new Promise<never>(() => {})
      throw error
    },
  ),
)

const app = createApp({
  health: lifecycle.health,
  tokens: env.tokens,
  run: runner(runtime),
  feed,
  report: (error) => console.error(`failed: ${errorLine(error)}`),
})
const server = await lifecycle.boot('listen', () => {
  const listening = app.listen({ port: env.port, hostname: env.host }).server
  if (!listening) throw new Error('no server')
  stopListener = () => drainListener(listening)
  return listening
})

console.log(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
