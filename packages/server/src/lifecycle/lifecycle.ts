/**
 * The process between start and stop: named boot steps, one drain with a deadline for a signal or a crash, and
 * the health body that says which of the two it is in.
 */
import { errorLine } from './error-line.ts'
import { createHealth, type Health } from './health.ts'

/** How long a drain may take; the supervisor's grace has to be longer. */
export const DRAIN_DEADLINE_MS = 20_000

const SLOW_STEP_MS = 500

export type LifecycleOptions = {
  /** `GIT_SHA` as the environment holds it */
  readonly version: string | undefined
  readonly deadlineMs?: number
  /**
   * How long after SIGTERM or SIGINT the first drain step waits, so the listener still accepts while health answers
   * 503: behind a proxy with a health check, more than its check interval. Part of the deadline; default 0.
   */
  readonly lingerMs?: number
  /** a drain step that takes at least this long is named with its time; default 500, 0 names every step */
  readonly slowStepMs?: number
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
  readonly console?: { log(line: string): void; error(line: string, cause?: unknown): void }
}

export type Lifecycle = {
  readonly health: Health
  /**
   * Runs one boot step and returns its result. A step that throws prints `boot failed at "<name>": <message>`
   * and drains before exiting 1. Once a drain has begun no boot step starts, and the promise never settles.
   */
  boot<T>(name: string, run: () => T | Promise<T>): Promise<T>
  /** Starts the drain once. An explicit code overrides step failures, but not crashes or the overall deadline. */
  stop(reason: string, exitCode?: number): Promise<void>
  /** Steps run in registration order, with `last` steps after ordinary ones. A timeout does not cancel work. */
  onDrain(name: string, run: () => unknown, options?: { timeoutMs?: number; last?: boolean }): void
}

type Step = { readonly name: string; readonly timeoutMs: number | undefined; run(): unknown }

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
    lingerMs = 0,
    slowStepMs = SLOW_STEP_MS,
    process: events = process,
    exit = process.exit.bind(process),
    clock = performance,
    timers = realTimers,
    console: out = console,
  } = options
  // A linger the deadline cuts would end every signal with 1 and run no step.
  if (!(lingerMs >= 0 && lingerMs < deadlineMs))
    throw new RangeError(
      `lingerMs must be from 0 to below ${deadlineMs} (deadlineMs), got ${lingerMs}`,
    )
  const health = createHealth(options.version)
  const steps: Step[] = []
  const finalSteps: Step[] = []
  function* drainSteps() {
    yield* steps
    yield* finalSteps
  }
  let draining = false
  let failed = false
  let stepFailed = false
  let ended = false

  const end = (code: number) => {
    if (ended) return
    ended = true
    exit(code)
  }

  const drain = async (cause: string, exitCode?: number, linger = 0) => {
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
    if (linger > 0) {
      out.log(`drain: lingering ${linger} ms before the first step`)
      await new Promise<void>((resolve) => {
        timers.after(linger, resolve)
      })
    }
    // Each queue is read as it grows. The exit does not wait for a boot step in flight.
    for (const step of drainSteps()) {
      if (ended) return
      current = step.name
      let cancelStep: (() => void) | undefined
      const stepBegan = clock.now()
      try {
        const work = step.run()
        if (step.timeoutMs === undefined) await work
        else {
          const ms = step.timeoutMs
          await Promise.race([
            work,
            new Promise<never>((_, reject) => {
              cancelStep = timers.after(ms, () => reject(new Error(`timed out after ${ms} ms`)))
            }),
          ])
        }
        const took = clock.now() - stepBegan
        if (took >= slowStepMs) out.log(`drain: step "${step.name}" took ${Math.round(took)} ms`)
      } catch (error) {
        stepFailed = true
        out.error(`drain: step "${step.name}" failed: ${errorLine(error)}`)
      } finally {
        cancelStep?.()
      }
    }
    if (ended) return
    cancel()
    out.log(`drained in ${Math.round(clock.now() - began)} ms`)
    end(failed ? 1 : (exitCode ?? (stepFailed ? 1 : 0)))
  }

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    events.on(signal, () => void drain(signal, undefined, lingerMs))
  }
  // A crash drains like a signal and ends 1, for the supervisor to restart the process.
  for (const crash of ['uncaughtException', 'unhandledRejection'] as const) {
    events.on(crash, (cause) => {
      failed = true
      const line = `${crash}: ${errorLine(cause)}`
      if (options.console) out.error(line, cause)
      else out.error(line)
      void drain(crash)
    })
  }

  return {
    health,
    stop: (reason, exitCode) => drain(reason, exitCode),
    async boot(name, run) {
      if (draining) return new Promise<never>(() => {})
      try {
        return await run()
      } catch (error) {
        failed = true
        out.error(`boot failed at "${name}": ${errorLine(error)}`)
        void drain('boot failure')
        return new Promise<never>(() => {})
      }
    },
    onDrain(name, run, options) {
      const queue = options?.last ? finalSteps : steps
      queue.push({ name, run, timeoutMs: options?.timeoutMs })
    },
  }
}
