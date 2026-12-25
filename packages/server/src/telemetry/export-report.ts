/**
 * Says that an export failed: the SDK reports it to a diagnostics logger nobody registers. A stderr line (the recovery goes to stdout), and for
 * traces and metrics a WARN record, which a failing log export must not make: it would feed itself. Both name the
 * signal and the status or error code, never the endpoint, a header or the collector's answer.
 */
import { logs, ROOT_CONTEXT, SeverityNumber, type Attributes } from '@opentelemetry/api'
import { ExportResultCode, type ExportResult } from '@opentelemetry/core'

/** While a signal keeps failing it gets one line in this time, not one per batch. */
const REPEAT_MS = 600_000

export type ExportReportOptions = {
  readonly signal: 'traces' | 'logs' | 'metrics'
  /** A clock in milliseconds that never goes back. */
  readonly now?: () => number
  /** Takes the failure lines. */
  readonly write?: (line: string) => void
  /** Takes the recovery line, which is no error. */
  readonly writeRecovery?: (line: string) => void
}

/** On the provider `startTelemetry` registered. The root context: an export belongs to no request's trace. */
function emitWarn(body: string, attributes: Attributes) {
  logs.getLogger('basalt-server/telemetry').emit({
    severityNumber: SeverityNumber.WARN,
    severityText: 'WARN',
    body,
    attributes,
    context: ROOT_CONTEXT,
  })
}

export function exportReport(options: ExportReportOptions): (result: ExportResult) => void {
  const {
    signal,
    now = () => performance.now(),
    write = console.error,
    writeRecovery = console.info,
  } = options
  let failures = 0
  let writtenAt = -Infinity
  /** A failure line is out and no recovery line has answered it. */
  let open = false

  return ({ code, error }) => {
    if (code === ExportResultCode.SUCCESS) {
      if (open) writeRecovery(`telemetry: ${signal} export works again`)
      open = false
      return
    }
    failures += 1
    if (now() - writtenAt < REPEAT_MS) return
    const count = failures > 1 ? ` (${failures} failures since the last such line)` : ''
    write(`telemetry: ${signal} export failed: ${reason(error)}${count}`)
    const attributes = {
      'basalt.telemetry.signal': signal,
      'basalt.telemetry.failures': failures,
      'error.type': errorType(error),
    }
    failures = 0
    writtenAt = now()
    open = true
    if (signal === 'logs') return
    try {
      emitWarn(`telemetry: ${signal} export failed`, attributes)
    } catch {
      // A server's log record processor that throws: the line is out, and a throw here would reach the exporter.
    }
  }
}

type ExportError = (Error & { code?: unknown }) | undefined

/**
 * An HTTP status or an error code where there is one: such a message may quote the host. The exporter's errors
 * without a code carry fixed texts (`Request timed out`).
 */
function errorType(error: ExportError): string {
  if (typeof error?.code === 'number' || typeof error?.code === 'string') return String(error.code)
  return error?.message.split('\n')[0] || 'unknown error'
}

/** For the line, where a bare number would not say what it counts. */
function reason(error: ExportError): string {
  return typeof error?.code === 'number' ? `HTTP ${error.code}` : errorType(error)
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
