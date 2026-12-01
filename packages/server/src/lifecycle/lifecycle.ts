/**
 * The process between start and stop: named boot steps, one drain with a deadline for a signal or a crash, and
 * the health body that says which of the two it is in.
 */
import { errorLine } from './error-line.ts'
import { createHealth, type Health } from './health.ts'

/** How long a drain may take; the supervisor's grace has to be longer. */
export const DRAIN_DEADLINE_MS = 20_000

export type LifecycleOptions = {
  /** `GIT_SHA` as the environment holds it */
  readonly version: string | undefined
  readonly deadlineMs?: number
  /** where the signal and crash handlers go; default `process` */
  readonly process?: {
    on(
      event: 'SIGTERM' | 'SIGINT' | 'uncaughtException' | 'unhandledRejection',
      listener: (cause: unknown) => void,
    ): unknown
  }
  /** ends the process; default `process.exit` */
  readonly exit?: (code: number) => void
  /** milliseconds on a monotonic clock; default `performance` */
  readonly clock?: { now(): number }
  readonly timers?: {
    /** runs `task` after `ms` and returns its cancel */
    after(ms: number, task: () => void): () => void
  }
  /** `log` takes what happened, `error` what failed; default `console` */
  readonly console?: { log(line: string): void; error(line: string): void }
}

export type Lifecycle = {
  readonly health: Health
  /**
   * Runs one boot step and returns its result. A step that throws prints `boot failed at "<name>": <message>`
   * and exits 1. Once a drain has begun no step starts, and the promise never settles.
   */
  boot<T>(name: string, run: () => T | Promise<T>): Promise<T>
  /** Adds a drain step. Steps run in the order they were added, each after the one before has ended. */
  onDrain(name: string, run: () => unknown): void
}

type Step = { readonly name: string; run(): unknown }

const realTimers: NonNullable<LifecycleOptions['timers']> = {
  after(ms, task) {
    const timer = setTimeout(task, ms)
    return () => clearTimeout(timer)
  },
}

/** Installs the handlers at once: call it first in the entry file, once per process. */
export function createLifecycle(options: LifecycleOptions): Lifecycle {
  const {
    deadlineMs = DRAIN_DEADLINE_MS,
    process: events = process,
    exit = process.exit.bind(process),
    clock = performance,
    timers = realTimers,
    console: out = console,
  } = options
  const health = createHealth(options.version)
  const steps: Step[] = []
  let draining = false
  let failed = false
  let ended = false

  const end = (code: number) => {
    if (ended) return
    ended = true
    exit(code)
  }

  const drain = async (cause: string) => {
    if (draining) return
    draining = true
    health.drain()
    out.log(`${cause}: draining`)
    const began = clock.now()
    let current = 'none'
    // The timer keeps the process alive, so a step that holds no handle still ends in the deadline.
    const cancel = timers.after(deadlineMs, () => {
      out.error(`drain: stuck in step "${current}" after ${deadlineMs} ms`)
      end(1)
    })
    // The array is read as it grows, so a step added while another runs is drained too. The exit does not wait for a
    // boot step in flight: with no step left to run, that step is cut off.
    for (const step of steps) {
      if (ended) return
      current = step.name
      try {
        await step.run()
      } catch (error) {
        failed = true
        out.error(`drain: step "${step.name}" failed: ${errorLine(error)}`)
      }
    }
    if (ended) return
    cancel()
    out.log(`drained in ${Math.round(clock.now() - began)} ms`)
    end(failed ? 1 : 0)
  }

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    events.on(signal, () => void drain(signal))
  }
  // A crash drains like a signal and ends 1, for the supervisor to restart the process.
  for (const crash of ['uncaughtException', 'unhandledRejection'] as const) {
    events.on(crash, (cause) => {
      failed = true
      out.error(`${crash}: ${errorLine(cause)}`)
      void drain(crash)
    })
  }

  return {
    health,
    async boot(name, run) {
      if (draining) return new Promise<never>(() => {})
      try {
        return await run()
      } catch (error) {
        failed = true
        out.error(`boot failed at "${name}": ${errorLine(error)}`)
        // A drain already running ends the process itself, with 1.
        if (!draining) end(1)
        return new Promise<never>(() => {})
      }
    },
    onDrain(name, run) {
      steps.push({ name, run })
    },
  }
}
