/**
 * Spike S8: the lifecycle on Effect 4. The process is one Scope. Its three finalizers, in the order a close
 * runs them (Scope runs the last registered first): the ordinary drain steps, then what layers acquired,
 * then the `last` steps.
 */
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Scope from 'effect/Scope'
import type * as ManagedRuntime from 'effect/ManagedRuntime'
import { createHealth, errorLine, type LifecycleOptions } from 'basalt-server/lifecycle'

export const DRAIN_DEADLINE_MS = 20_000

type Step = {
  readonly name: string
  readonly run: Effect.Effect<unknown, unknown>
  readonly timeoutMs: number | undefined
}
export type StepOptions = { readonly timeoutMs?: number; readonly last?: boolean }

export type NativeOptions = Pick<
  LifecycleOptions,
  'version' | 'deadlineMs' | 'process' | 'exit' | 'clock' | 'console'
> & {
  /** default `Effect.sleep` */
  readonly sleep?: (ms: number) => Effect.Effect<void>
}

export function makeLifecycle(options: NativeOptions) {
  const {
    deadlineMs = DRAIN_DEADLINE_MS,
    process: events = process,
    exit = process.exit.bind(process),
    clock = performance,
    console: out = console,
    sleep = (ms: number) => Effect.sleep(ms),
  } = options
  const health = createHealth(options.version)
  const queues: { ordinary: Step[]; last: Step[] } = { ordinary: [], last: [] }
  let draining = false
  let failed = false
  let stepFailed = false
  let ended = false
  let current = 'none'

  const end = (code: number) =>
    Effect.sync(() => {
      if (ended) return
      ended = true
      exit(code)
    })

  const report = (name: string, cause: Cause.Cause<unknown>) =>
    Effect.sync(() => {
      stepFailed = true
      out.error(`drain: step "${name}" failed: ${errorLine(Cause.squash(cause))}`)
    })

  /** One named drain step. It never fails; a timeout leaves the work running, as today. */
  const step = (name: string, run: Effect.Effect<unknown, unknown>, timeoutMs?: number) =>
    Effect.suspend(() => {
      if (ended) return Effect.void
      current = name
      const bounded =
        timeoutMs === undefined
          ? run
          : Effect.gen(function* () {
              const work = yield* Effect.forkDetach(Effect.interruptible(run), {
                startImmediately: true,
              })
              yield* Effect.interruptible(
                Effect.raceFirst(
                  Fiber.join(work),
                  sleep(timeoutMs).pipe(
                    Effect.andThen(Effect.fail(new Error(`timed out after ${timeoutMs} ms`))),
                  ),
                ),
              )
            })
      return bounded.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => report(name, cause)),
      )
    })

  /** The queue is read as it grows: a boot step in flight may still register. */
  const walk = (queue: Step[]) =>
    Effect.gen(function* () {
      for (let index = 0; index < queue.length; index += 1) {
        const next = queue[index]!
        yield* step(next.name, next.run, next.timeoutMs)
      }
    })

  const scope = Scope.makeUnsafe('sequential')
  Effect.runSync(Scope.addFinalizer(scope, walk(queues.last)))
  const resources = Scope.forkUnsafe(scope, 'sequential')
  Effect.runSync(Scope.addFinalizer(scope, walk(queues.ordinary)))

  const drain = (cause: string, exitCode?: number) =>
    Effect.suspend(() => {
      if (draining) return Effect.void
      draining = true
      health.drain()
      out.log(`${cause}: draining`)
      const began = clock.now()
      return Effect.gen(function* () {
        // A close cannot be interrupted, so the deadline races a fiber that waits for it.
        const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void), {
          startImmediately: true,
        })
        const closed = yield* Effect.raceFirst(
          Fiber.await(closing),
          sleep(deadlineMs).pipe(Effect.as(undefined)),
        )
        if (closed === undefined) {
          out.error(`drain: stuck in step "${current}" after ${deadlineMs} ms`)
          return yield* end(1)
        }
        if (Exit.isFailure(closed)) yield* report(current, closed.cause)
        if (ended) return
        out.log(`drained in ${Math.round(clock.now() - began)} ms`)
        yield* end(failed ? 1 : (exitCode ?? (stepFailed ? 1 : 0)))
      })
    })

  const trigger = (cause: string, exitCode?: number) => Effect.runPromise(drain(cause, exitCode))

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    events.on(signal, () => void trigger(signal))
  }
  for (const crash of ['uncaughtException', 'unhandledRejection'] as const) {
    events.on(crash, (cause) => {
      failed = true
      const line = `${crash}: ${errorLine(cause)}`
      if (options.console) out.error(line, cause)
      else out.error(line)
      void trigger(crash)
    })
  }

  /** A named boot acquisition. A failure or defect drains and the effect never ends. */
  const boot = <A, E, R>(
    name: string,
    acquire: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, never, R> =>
    Effect.suspend(() => {
      if (draining) return Effect.never
      return acquire.pipe(
        Effect.catchCause((cause) => {
          failed = true
          out.error(`boot failed at "${name}": ${errorLine(Cause.squash(cause))}`)
          void trigger('boot failure')
          return Effect.never
        }),
      )
    })

  /**
   * Builds a runtime's layer and hands its disposal to the resource scope. A drain that disposes the runtime
   * mid-build interrupts whoever waits for it; without the catch that interrupt is an unhandled rejection,
   * which turns a clean stop into a crash.
   */
  const runtime = <R, E>(managed: ManagedRuntime.ManagedRuntime<R, E>) =>
    Scope.addFinalizer(resources, managed.disposeEffect).pipe(
      Effect.andThen(
        boot(
          'layers',
          managed.contextEffect.pipe(
            Effect.catchCause((cause) => (draining ? Effect.never : Effect.failCause(cause))),
          ),
        ),
      ),
    )

  return {
    health,
    runtime,
    boot,
    stop: drain,
    /** closed after the ordinary steps and before the `last` ones; layers live here */
    resources,
    /** a named release inside a layer, so a failure and the deadline can name it */
    step,
    onDrain(name: string, run: Effect.Effect<unknown, unknown>, stepOptions?: StepOptions) {
      const queue = stepOptions?.last ? queues.last : queues.ordinary
      queue.push({ name, run, timeoutMs: stepOptions?.timeoutMs })
    },
  }
}

export type NativeLifecycle = ReturnType<typeof makeLifecycle>
