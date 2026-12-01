/**
 * Says on stderr that an export failed: the SDK reports it to a diagnostics logger nobody registers. A line
 * names the signal and the status or error code, never the endpoint, a header or the collector's answer.
 */
import { ExportResultCode, type ExportResult } from '@opentelemetry/core'

/** While a signal keeps failing it gets one line in this time, not one per batch. */
const REPEAT_MS = 600_000

export type ExportReportOptions = {
  readonly signal: 'traces' | 'logs' | 'metrics'
  /** A clock in milliseconds that never goes back. */
  readonly now?: () => number
  readonly write?: (line: string) => void
}

export function exportReport(options: ExportReportOptions): (result: ExportResult) => void {
  const { signal, now = () => performance.now(), write = console.error } = options
  let failures = 0
  let writtenAt = -Infinity
  /** A failure line is out and no recovery line has answered it. */
  let open = false

  return ({ code, error }) => {
    if (code === ExportResultCode.SUCCESS) {
      if (open) write(`telemetry: ${signal} export works again`)
      open = false
      return
    }
    failures += 1
    if (now() - writtenAt < REPEAT_MS) return
    const count = failures > 1 ? ` (${failures} failures since the last such line)` : ''
    write(`telemetry: ${signal} export failed: ${reason(error)}${count}`)
    failures = 0
    writtenAt = now()
    open = true
  }
}

/**
 * An HTTP status or an error code where there is one: such a message may quote the host. The exporter's errors
 * without a code carry fixed texts (`Request timed out`).
 */
function reason(error: (Error & { code?: unknown }) | undefined): string {
  if (typeof error?.code === 'number') return `HTTP ${error.code}`
  if (typeof error?.code === 'string') return error.code
  return error?.message.split('\n')[0] || 'unknown error'
}

type Export<Items> = (items: Items, done: (result: ExportResult) => void) => void

/** Reports every result of `exporter`, after the SDK has it: a report that throws loses no batch. */
export function reportExports<Items, Exporter extends object>(
  signal: ExportReportOptions['signal'],
  exporter: Exporter & { export: Export<Items> },
): Exporter {
  const report = exportReport({ signal })
  const send: Export<Items> = exporter.export.bind(exporter)
  exporter.export = (items: Items, done: (result: ExportResult) => void) => {
    send(items, (result) => {
      done(result)
      report(result)
    })
  }
  return exporter
}
