/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, migrate, compose, listen;
 * SIGTERM and SIGINT drain. Source of the shape: free-planning-poker, `apps/api/src/main.ts`.
 */
import { fileURLToPath } from 'node:url'
import { createApp } from './app.ts'
import { drain, errorLine } from './app/drain.ts'
import { compose } from './compose.ts'
import { migrateOnStart } from './db/client.ts'
import { parseEnv } from './env.ts'
import { startAppTelemetry } from './telemetry.ts'

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url))
const DRAIN_POLL_MS = 20

/** A failed boot step prints one line and ends the process. */
async function boot<T>(step: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    console.error(`boot failed at "${step}": ${errorLine(error)}`)
    return process.exit(1)
  }
}

const env = await boot('env', () => parseEnv(process.env))
// The lifecycle part makes its `shutdown()` the drain's last step.
// oxlint-disable-next-line no-unused-vars
const telemetry = await boot('telemetry', () => startAppTelemetry(env))
await boot('migrate', () => migrateOnStart(env.databaseUrl, MIGRATIONS))
const { deps, release, app } = await boot('compose', async () => {
  const composed = await compose(env, {
    report: (error) => console.error(`failed: ${errorLine(error)}`),
    log: (line) => console.log(line),
  })
  return { ...composed, app: createApp(composed.deps) }
})
const server = await boot('listen', () => {
  const listening = app.listen({ port: env.port, hostname: env.host }).server
  if (!listening) throw new Error('no server')
  return listening
})

/**
 * Stops accepting and waits for the requests in flight, then closes the idle kept-alive sockets, which
 * would hold the server open. Bun's graceful `stop()` is not awaited: it never resolves past a request
 * that does not end, and the drain deadline is what ends that.
 */
async function stopListener() {
  void server.stop(false)
  while (server.pendingRequests > 0) await Bun.sleep(DRAIN_POLL_MS)
  await app.stop(true)
}

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`${signal}: draining`)
  deps.health.drain()
  const code = await drain([{ name: 'listener', run: stopListener }, ...release], {
    after: (ms, task) => {
      const timer = setTimeout(task, ms)
      return () => clearTimeout(timer)
    },
    log: (line) => console.error(line),
  })
  process.exit(code)
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal))
}

console.log(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
