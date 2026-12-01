/** What `/health` answers, kept in memory: reading it never waits for a dependency. */
export type HealthReport =
  | { readonly status: 'ok'; readonly version: string }
  | { readonly status: 'degraded'; readonly version: string; readonly reasons: readonly string[] }
  | { readonly status: 'draining'; readonly version: string }

export type Health = {
  report(): HealthReport
  /** Names why the server is degraded, or clears the name with `null`. A reason is a fixed code. */
  setReason(key: string, reason: string | null): void
  /** From now on the report is `draining`; there is no way back. */
  drain(): void
}

export function createHealth(version: string): Health {
  const reasons = new Map<string, string>()
  let draining = false
  return {
    report() {
      if (draining) return { status: 'draining', version }
      if (reasons.size > 0) return { status: 'degraded', version, reasons: [...reasons.values()] }
      return { status: 'ok', version }
    },
    setReason(key, reason) {
      if (reason === null) reasons.delete(key)
      else reasons.set(key, reason)
    },
    drain() {
      draining = true
    },
  }
}
