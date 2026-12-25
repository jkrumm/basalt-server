/**
 * The process between start and stop: named boot steps, one drain with a deadline for a signal or a crash, and
 * the health body that says which of the two it is in.
 */
import { SeverityNumber, type Attributes } from '@opentelemetry/api'

import { errorLine } from './error-line.ts'
import { createHealth, type Health } from './health.ts'
import { record } from './record.ts'

/** How long a drain may take; the supervisor's grace has to be longer, by `LAST_STEPS_MS` too. */
export const DRAIN_DEADLINE_MS = 20_000

/** What the `last` steps get in all once the deadline has passed. */
const LAST_STEPS_MS = 1000

const SLOW_STEP_MS = 500

const FRAME = /^[ \t]+at /m

/**
 * The type, message and stack of what was thrown, for a log record. The stack starts at its first frame: the lines
 * before it repeat the message, which can carry a query's parameters (`error-line.ts`).
 */
function exception(error: unknown): Attributes {
  const attributes: Attributes = {
    'exception.type': error instanceof Error ? error.constructor.name : '_OTHER',
    'exception.message': errorLine(error),
  }
  if (error instanceof Error && typeof error.stack === 'string') {
    // The message can run over several lines, one of them looking like a frame: look for the first one after it.
    // A stack that does not hold its message (rewritten) has no safe start: none is recorded.
    const message = error.stack.indexOf(error.message)
    const from = message + error.message.length
    const frames = message < 0 ? null : FRAME.exec(error.stack.slice(from))
    if (frames) attributes['exception.stacktrace'] = error.stack.slice(from + frames.index)
  }
  return attributes
}

export type LifecycleOptions = {
  /** `GIT_SHA` as the environment holds it */
  readonly version: string | undefined
  readonly deadlineMs?: number
  /**
   * How long after SIGTERM or SIGINT the first drain step waits, so the listener still accepts while health answers
   * 503: behind a proxy with a health check, more than its check interval. Part of the deadline; default 0.
   */
  readonly lingerMs?: number
  /** a drain step that declares no `expectedMs` and takes at least this long is named with its time; default 500, 0 names every such step */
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
  /**
   * Steps run in registration order, with `last` steps after ordinary ones. A timeout does not cancel work. A step
   * that declares `expectedMs` is named only when it takes longer, instead of from `slowStepMs` on.
   */
  onDrain(name: string, run: () => unknown, options?: DrainOptions): void
}

export type DrainOptions = {
  readonly timeoutMs?: number
  /** how long the step is meant to take */
  readonly expectedMs?: number
  readonly last?: boolean
}

type Step = {
  readonly name: string
  readonly timeoutMs: number | undefined
  readonly expectedMs: number | undefined
  run(): unknown
}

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
  let stepsDone = false
  // Once, before the first last step: the telemetry flush is one, and a record after it never leaves.
  const recordStepsDone = () => {
    if (stepsDone) return
    stepsDone = true
    record('drain.steps_done', SeverityNumber.INFO, 'drain: steps done')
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

  const begun = new Set<Step>()

  /** Runs one step and says how it went; it never rejects. */
  const runStep = async (step: Step) => {
    begun.add(step)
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
      if (step.expectedMs === undefined ? took >= slowStepMs : took > step.expectedMs) {
        const line = `drain: step "${step.name}" took ${Math.round(took)} ms`
        out.log(line)
        record('drain.step.slow', SeverityNumber.WARN, line, () => ({
          'basalt.lifecycle.step': step.name,
        }))
      }
    } catch (error) {
      stepFailed = true
      const what = `drain: step "${step.name}" failed`
      out.error(`${what}: ${errorLine(error)}`)
      record('drain.step.failed', SeverityNumber.ERROR, what, () => ({
        'basalt.lifecycle.step': step.name,
        ...exception(error),
      }))
    } finally {
      cancelStep?.()
    }
  }

  /** Past the deadline: the last steps no one has started, so the telemetry flush still sends `drain.stuck`. */
  const endStuck = async () => {
    const cancel = timers.after(LAST_STEPS_MS, () => end(1))
    for (const step of finalSteps) {
      if (ended) return
      if (!begun.has(step)) await runStep(step)
    }
    cancel()
    end(1)
  }

  const drain = async (cause: string, exitCode?: number, linger = 0) => {
    if (draining) return
    draining = true
    health.drain()
    out.log(`${cause}: draining`)
    record('drain.start', SeverityNumber.INFO, `${cause}: draining`)
    const began = clock.now()
    let current = 'none'
    let stuck: Promise<void> | undefined
    // The timer keeps the process alive, so a step that holds no handle still ends in the deadline.
    const cancel = timers.after(deadlineMs, () => {
      const line = `drain: stuck in step "${current}" after ${deadlineMs} ms`
      out.error(line)
      record('drain.stuck', SeverityNumber.ERROR, line, () => ({
        'basalt.lifecycle.step': current,
      }))
      stuck = endStuck()
    })
    if (linger > 0) {
      out.log(`drain: lingering ${linger} ms before the first step`)
      await new Promise<void>((resolve) => {
        timers.after(linger, resolve)
      })
    }
    // Each queue is read as it grows. The exit does not wait for a boot step in flight.
    for (const step of drainSteps()) {
      // A stuck step that returns late: `endStuck` has the rest and the exit.
      if (stuck) return stuck
      if (finalSteps.includes(step)) recordStepsDone()
      current = step.name
      await runStep(step)
    }
    if (stuck) return stuck
    recordStepsDone()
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
      record('crash', SeverityNumber.ERROR, crash, () => exception(cause))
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
        const what = `boot failed at "${name}"`
        out.error(`${what}: ${errorLine(error)}`)
        record('boot.failed', SeverityNumber.ERROR, what, () => exception(error))
        void drain('boot failure')
        return new Promise<never>(() => {})
      }
    },
    onDrain(name, run, options) {
      const queue = options?.last ? finalSteps : steps
      queue.push({ name, run, timeoutMs: options?.timeoutMs, expectedMs: options?.expectedMs })
    },
  }
}
