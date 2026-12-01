/**
 * The ordered stop with a deadline. Source: software-factory, `apps/server/src/shutdown.ts` (steps in
 * order, a failing step does not skip the rest, the deadline names the step it was in).
 */
export const DRAIN_DEADLINE_MS = 20_000

export type DrainStep = { readonly name: string; run(): Promise<unknown> }

export type DrainPorts = {
  /** Runs `task` after `ms` and returns its cancel. */
  after(ms: number, task: () => void): () => void
  log(line: string): void
}

/** The exit code: 0 when every step ended well, 1 when one failed or the deadline passed. */
export function drain(
  steps: readonly DrainStep[],
  ports: DrainPorts,
  deadlineMs = DRAIN_DEADLINE_MS,
): Promise<number> {
  return new Promise((resolve) => {
    let current = 'start'
    let expired = false
    const cancel = ports.after(deadlineMs, () => {
      expired = true
      ports.log(`drain: stuck in step "${current}" after ${deadlineMs} ms`)
      resolve(1)
    })
    const run = async () => {
      let code = 0
      for (const step of steps) {
        if (expired) return
        current = step.name
        try {
          await step.run()
        } catch (error) {
          code = 1
          ports.log(`drain: step "${step.name}" failed: ${errorLine(error)}`)
        }
      }
      cancel()
      resolve(code)
    }
    void run()
  })
}

/**
 * An error as one line. A query error carries its parameters in the message, so its cause (what
 * the database said) is printed in its place.
 */
export function errorLine(error: unknown): string {
  const shown = error instanceof Error && error.cause instanceof Error ? error.cause : error
  const text = shown instanceof Error ? shown.message || shown.name : String(shown)
  return text.replace(/\s+/g, ' ').trim()
}
