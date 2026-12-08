/**
 * Spike S8: `src/index.ts` on the Effect lifecycle. What composition opens is one layer, built into one
 * ManagedRuntime that the lifecycle's resource scope disposes: after the listener, before the telemetry flush.
 */
import { drainListener, errorLine } from 'basalt-server/lifecycle'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { fileURLToPath } from 'node:url'
import { compose, type Composed } from '../compose.ts'
import { migrateOnStart } from '../db/client.ts'
import { parseEnv } from '../env.ts'
import { startAppTelemetry } from '../telemetry.ts'
import { makeLifecycle } from './lifecycle.ts'
import { createApp } from './app.ts'
import { Notes } from './services.ts'

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url))

const lifecycle = makeLifecycle({ version: process.env['GIT_SHA'] })
const sync = <A>(run: () => A) => Effect.try({ try: run, catch: (error) => error })
const promise = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error })

const program = Effect.gen(function* () {
  const env = yield* lifecycle.boot(
    'env',
    sync(() => parseEnv(process.env)),
  )
  const telemetry = yield* lifecycle.boot(
    'telemetry',
    sync(() => startAppTelemetry(env)),
  )
  lifecycle.onDrain(
    'telemetry',
    promise(() => telemetry.shutdown()),
    { last: true },
  )
  yield* lifecycle.boot(
    'migrate',
    promise(() => migrateOnStart(env.databaseUrl, MIGRATIONS)),
  )

  let composed: Composed | undefined
  let stopListener: (() => Promise<void>) | undefined
  const live = Layer.effect(
    Notes,
    Effect.gen(function* () {
      const opened = yield* lifecycle.boot(
        'compose',
        promise(() =>
          compose(env, {
            health: lifecycle.health,
            report: (error) => console.error(`failed: ${errorLine(error)}`),
            log: (line) => console.log(line),
          }),
        ),
      )
      composed = opened
      for (const step of opened.beforeStop)
        lifecycle.onDrain(
          step.name,
          promise(() => step.run()),
        )
      lifecycle.onDrain(
        'listener',
        promise(async () => stopListener?.()),
      )
      // Finalizers run last registered first, so they are registered against the release order.
      for (const step of opened.release.toReversed()) {
        yield* Effect.addFinalizer(() =>
          lifecycle.step(
            step.name,
            promise(() => step.run()),
          ),
        )
      }
      return opened.deps.notes
    }),
  )
  const runtime = ManagedRuntime.make(live)
  yield* lifecycle.runtime(runtime)
  const { deps, start } = composed!

  const server = yield* lifecycle.boot(
    'listen',
    sync(() => {
      const listening = createApp(deps, runtime).listen({
        port: env.port,
        hostname: env.host,
      }).server
      if (!listening) throw new Error('no server')
      stopListener = () => drainListener(listening)
      return listening
    }),
  )
  console.log(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
  yield* lifecycle.boot('schedules', sync(start))
})

await Effect.runPromise(program)
