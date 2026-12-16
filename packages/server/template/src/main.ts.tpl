/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, runtime, listen. The services are one
 * layer in one ManagedRuntime; the drain is the listener, the runtime (it releases what the layer acquired, in
 * reverse), then the telemetry flush. Signals, the deadline and the exit are `basalt-server/lifecycle`'s.
 */
import { bootRuntime, runner } from 'basalt-server/effect'
import { createLifecycle, drainListener } from 'basalt-server/lifecycle'
import { createLog } from 'basalt-server/telemetry'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import { parseEnv } from './core/env.ts'
import { createApp } from './http/app.ts'
import { servicesLayer } from './services/layer.ts'
import { startAppTelemetry } from './telemetry.ts'

/** Effect's log lines as the process prints its own: the message alone, failures on stderr. */
const lines = Logger.make(({ message, logLevel }) => {
  const text = Array.isArray(message) ? message.join(' ') : String(message)
  if (logLevel === 'Error' || logLevel === 'Fatal') console.error(text)
  else console.log(text)
})

const log = createLog({ scope: '{{name}}' })
const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('env', () => parseEnv(process.env))
const telemetry = await lifecycle.boot('telemetry', () => startAppTelemetry(env))
// Last, so it still sends what the steps before it recorded.
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })

let stopListener: (() => Promise<void>) | undefined
// In drain order: the listener first, then the runtime that bootRuntime registers.
lifecycle.onDrain('listener', () => stopListener?.())
const runtime = await bootRuntime(
  lifecycle,
  servicesLayer(env).pipe(Layer.provideMerge(Logger.layer([lines]))),
)

const app = createApp({
  health: lifecycle.health,
  tokens: env.tokens,
  run: runner(runtime),
  // The error goes beside the line, never into it: `dropLogErrorMessages` scrubs the `exception.*` attributes alone.
  report: (error) => log.error('failed', { error }),
})
const server = await lifecycle.boot('listen', () => {
  const listening = app.listen({ port: env.port, hostname: env.host }).server
  if (!listening) throw new Error('no server')
  stopListener = () => drainListener(listening)
  return listening
})

log.info(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
