/** What `/health` answers, kept in memory: reading it never waits for a dependency. */
export type HealthReport = {
  readonly status: 'ok' | 'degraded' | 'draining'
  /** the running build, `unknown` when the caller had none */
  readonly version: string
  readonly reasons: readonly string[]
}

export type Health = {
  report(): HealthReport
  /** The report as JSON: 503 while draining, 200 otherwise. */
  response(): Response
  /** Names why the server is degraded, or clears the name with `null`. A reason is a short fixed code. */
  setReason(key: string, reason: string | null): void
  /** From now on the report is `draining`; there is no way back. */
  drain(): void
}

export function createHealth(version: string | undefined): Health {
  const build = version || 'unknown'
  const reasons = new Map<string, string>()
  let draining = false
  const report = (): HealthReport => {
    const status = draining ? 'draining' : reasons.size > 0 ? 'degraded' : 'ok'
    return { status, version: build, reasons: [...reasons.values()] }
  }
  return {
    report,
    response: () => Response.json(report(), { status: draining ? 503 : 200 }),
    setReason(key, reason) {
      if (reason === null) reasons.delete(key)
      else reasons.set(key, reason)
    },
    drain() {
      draining = true
    },
  }
}
