/** The Effect lifecycle behind today's `Lifecycle` type, so today's tests run against it. */
import * as Effect from 'effect/Effect'
import type { Lifecycle, LifecycleOptions } from 'basalt-server/lifecycle'
import { makeLifecycle, type NativeLifecycle } from './lifecycle.ts'

export { DRAIN_DEADLINE_MS } from './lifecycle.ts'
export type { LifecycleOptions }

const attempt = <T>(run: () => T | Promise<T>) =>
  Effect.tryPromise({ try: async () => run(), catch: (error) => error })

export function createLifecycle(
  options: LifecycleOptions,
): Lifecycle & { native: NativeLifecycle } {
  const { timers, ...rest } = options
  const native = makeLifecycle({
    ...rest,
    ...(timers
      ? {
          sleep: (ms: number) =>
            Effect.callback<void>((resume) => {
              const cancel = timers.after(ms, () => resume(Effect.void))
              return Effect.sync(cancel)
            }),
        }
      : {}),
  })
  return {
    native,
    health: native.health,
    stop: (reason, exitCode) => Effect.runPromise(native.stop(reason, exitCode)),
    boot: (name, run) => Effect.runPromise(native.boot(name, attempt(run))),
    onDrain: (name, run, stepOptions) => native.onDrain(name, attempt(run), stepOptions),
  }
}
