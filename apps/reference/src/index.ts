/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, migrate, runtime, listen. The
 * services are one layer in one ManagedRuntime; the drain is the event streams, the listener, the runtime (it
 * releases what the layer acquired, in reverse), then the telemetry flush. Signals, the deadline and the exit are
 * `basalt-server/lifecycle`'s.
 */
import { bootRuntime, runner } from 'basalt-server/effect'
import { underActiveSpan } from 'basalt-server/effect/tracing'
import { createFeed } from 'basalt-server/elysia'
import { createLifecycle, drainListener } from 'basalt-server/lifecycle'
import { createLog } from 'basalt-server/telemetry'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import { fileURLToPath } from 'node:url'
import { parseEnv } from './core/env.ts'
import type { Note } from './core/notes.ts'
import { createApp, listenOptions } from './http/app.ts'
import { noteEvents } from './http/notes.ts'
import { relaySender } from './http/relay.ts'
import { createNoteSockets } from './http/socket.ts'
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

const log = createLog({ scope: 'basalt-reference' })
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('env', () => parseEnv(process.env))
const telemetry = await lifecycle.boot('telemetry', () => startAppTelemetry(env))
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
await lifecycle.boot('migrate', () =>
  Effect.runPromise(migrateOnStart(env.databaseUrl, MIGRATIONS)),
)

const feed = createFeed<Note>()
const sockets = createNoteSockets(feed)
let stopListener: (() => Promise<void>) | undefined

// In drain order. The sockets close first, with the code that tells a client to reconnect elsewhere; the event streams
// end next, as the listener waits for them. The runtime is disposed after them (it releases what the layer acquired,
// in reverse). The telemetry flush is last, so it still sends what the steps before it recorded.
lifecycle.onDrain('sockets', async () => {
  const left = await sockets.drain()
  if (left > 0) log.info(`drain: ${left} sockets still open`)
})
lifecycle.onDrain('event streams', async () => feed.close())
lifecycle.onDrain('listener', () => stopListener?.())
const runtime = await bootRuntime(
  lifecycle,
  servicesLayer({ ...env, health: lifecycle.health }).pipe(
    Layer.provideMerge(noteEvents(feed)),
    Layer.provideMerge(Logger.layer([lines])),
  ),
)

const execute = runner(runtime)

const app = createApp({
  health: lifecycle.health,
  tokens: env.tokens,
  sessionSecret: env.sessionSecret,
  // The request's span is taken here, where the handler starts the program.
  run: (program, request) => execute(underActiveSpan(program), request),
  feed,
  sockets,
  relay: relaySender(env.otlpEndpoint, env.otlpHeaders),
  report: (error) => log.error('failed', { error }),
})
const server = await lifecycle.boot('listen', () => {
  const listening = app.listen({
    port: env.port,
    hostname: env.host,
    ...listenOptions(sockets),
  }).server
  if (!listening) throw new Error('no server')
  stopListener = () => drainListener(listening)
  return listening
})

log.info(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
