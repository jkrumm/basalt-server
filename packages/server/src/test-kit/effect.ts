/**
 * `basalt-server/test/effect`: the fakes and the clock a test of Effect services runs on. A write made inside a
 * transaction applies when it commits, and not at all when it fails, as the database does.
 */
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Semaphore from 'effect/Semaphore'
import * as TestClock from 'effect/testing/TestClock'
import { Transactions } from '../effect/transactions.ts'

/** The writes of the transaction the fiber is in. */
const Pending = Context.Reference<(() => void)[] | undefined>('basalt-server/test/effect/Pending', {
  defaultValue: () => undefined,
})

/** Applies `write` when the fiber's transaction commits, or at once outside one: what a fake store's insert calls. */
export const onCommit = (write: () => void) =>
  Effect.gen(function* () {
    const pending = yield* Pending
    if (pending) pending.push(write)
    else write()
  })

/** One at a time, so a condition read inside one still holds when it commits, as under a row lock. */
export const memoryTransactions = Layer.effect(
  Transactions,
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1)
    return Transactions.of({
      run: (work) =>
        Effect.gen(function* () {
          // Inside a transaction the work joins it as a savepoint: its writes join only when it succeeds.
          const outer = yield* Pending
          if (outer) {
            const writes: (() => void)[] = []
            const value = yield* Effect.provideService(work, Pending, writes)
            outer.push(...writes)
            return value
          }
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const writes: (() => void)[] = []
              const value = yield* Effect.provideService(work, Pending, writes)
              for (const write of writes) write()
              return value
            }),
          )
        }),
    })
  }),
)

/**
 * `layer` in a runtime with a `TestClock` set to `start`: time moves only when `advance` says so, and a fork that
 * sleeps or runs on a schedule wakes then. `run` takes a program of the layer's services. The clock is set before the
 * layer is built, so a layer that forks a repeating sleep (a rate limiter's sweep) does not wake once for every
 * interval since 1970.
 */
export async function testRuntime<A, E>(
  layer: Layer.Layer<A, E>,
  options: { readonly start: string | number | Date },
) {
  const started = Layer.effectDiscard(TestClock.setTime(new Date(options.start).getTime())).pipe(
    Layer.provideMerge(TestClock.layer()),
  )
  const clocked = layer.pipe(Layer.provideMerge(started))
  const runtime = ManagedRuntime.make(clocked)
  const run = <X, Err>(program: Effect.Effect<X, Err, Layer.Success<typeof clocked>>) =>
    runtime.runPromise(program)
  await run(Effect.void)
  return { runtime, run, advance: (ms: number) => run(TestClock.adjust(ms)) }
}
