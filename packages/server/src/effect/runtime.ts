/**
 * The one `ManagedRuntime` of a process, tied to `basalt-server/lifecycle`: it is built as a boot step and disposed as
 * a drain step, which releases what the layer acquired in reverse.
 */
import type * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type { Lifecycle } from '../lifecycle/lifecycle.ts'

export type BootRuntimeOptions = {
  /** The boot step's name; default `runtime` */
  readonly name?: string
  /**
   * Dispose with the `last` drain steps, after every ordinary one: for a layer that holds what the other drain steps
   * still write to (a pool). Default: an ordinary step, at the place of the call.
   */
  readonly last?: boolean
}

/**
 * Builds the layer now, so a failure to acquire a service is a boot failure, and registers the dispose drain step.
 * Call it after the drain steps that must run before it (the event streams, the listener): steps run in
 * registration order. `last: true` moves the dispose behind all ordinary steps whatever the order of the calls. A drain that begins during the build interrupts it, which is no boot failure.
 */
export async function bootRuntime<R, E>(
  lifecycle: Pick<Lifecycle, 'boot' | 'onDrain' | 'health'>,
  layer: Layer.Layer<R, E>,
  options: BootRuntimeOptions = {},
): Promise<ManagedRuntime.ManagedRuntime<R, E>> {
  const runtime = ManagedRuntime.make(layer)
  lifecycle.onDrain(
    'effect runtime',
    async () => {
      const began = performance.now()
      await runtime.dispose()
      console.log(`effect runtime: disposed in ${Math.round(performance.now() - began)} ms`)
    },
    { last: options.last === true },
  )
  await lifecycle.boot(options.name ?? 'runtime', () =>
    runtime.context().then(
      () => undefined,
      (error: unknown) => {
        if (lifecycle.health.report().status === 'draining') return new Promise<never>(() => {})
        throw error
      },
    ),
  )
  return runtime
}
