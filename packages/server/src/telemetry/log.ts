/** A log line for code without Effect: one call writes a console line and an OpenTelemetry log record. */
import { logs, SeverityNumber, type Attributes } from '@opentelemetry/api'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogLine = {
  readonly level: LogLevel
  readonly message: string
  /** As the call passed them: an `Error` is still an `Error`, an `undefined` is still there. */
  readonly attributes: Readonly<Record<string, unknown>>
}

export type LogOptions = {
  /** The logger's name on every record, usually the service. */
  readonly scope: string
  /**
   * `'text'` (default): the message, then the attributes as JSON, to the console method of the level.
   * `false`: no console line, a record only. A function gets the line instead of the console, for a server that keeps
   * its own line shape or scrubs it.
   */
  readonly console?: 'text' | false | ((line: LogLine) => void)
}

type LogCall = (message: string, attributes?: Record<string, unknown>) => void

export type Log = {
  readonly debug: LogCall
  readonly info: LogCall
  readonly warn: LogCall
  readonly error: LogCall
}

const LEVELS = {
  debug: { number: SeverityNumber.DEBUG, text: 'DEBUG', print: 'debug' },
  info: { number: SeverityNumber.INFO, text: 'INFO', print: 'log' },
  warn: { number: SeverityNumber.WARN, text: 'WARN', print: 'warn' },
  error: { number: SeverityNumber.ERROR, text: 'ERROR', print: 'error' },
} as const satisfies Record<
  LogLevel,
  { number: SeverityNumber; text: string; print: keyof Console }
>

/** Undefined is dropped, a primitive kept, the first `Error` becomes the three `exception.*` keys, the rest is JSON. */
function convert(attributes: Readonly<Record<string, unknown>>): Attributes {
  const converted: Attributes = {}
  let seenError = false
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      converted[key] = value
    } else if (value instanceof Error && !seenError) {
      seenError = true
      converted['exception.type'] = value.name
      converted['exception.message'] = value.message
      if (value.stack !== undefined) converted['exception.stacktrace'] = value.stack
    } else {
      converted[key] = stringify(value)
    }
  }
  return converted
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * A logger for code without Effect (Effect code logs with `Effect.log` under `loggingLayer`). Each call emits one
 * record in the active context, so a call inside `withSpan` carries that trace and span id; the provider is looked up
 * per call, so a log line before `startTelemetry` or without an endpoint writes the console line only. Nothing is
 * redacted here: scrub with `logRecordProcessors` of `startTelemetry`, and with a writer for the console line.
 */
export function createLog({ scope, console: sink = 'text' }: LogOptions): Log {
  const write = (level: LogLevel, message: string, attributes: Record<string, unknown> = {}) => {
    const { number, text, print } = LEVELS[level]
    const converted = convert(attributes)
    logs.getLogger(scope).emit({
      severityNumber: number,
      severityText: text,
      body: message,
      attributes: converted,
    })
    if (sink === false) return
    if (typeof sink === 'function') {
      sink({ level, message, attributes })
      return
    }
    const { 'exception.stacktrace': _stack, ...shown } = converted
    console[print](Object.keys(shown).length > 0 ? `${message} ${JSON.stringify(shown)}` : message)
  }
  return {
    debug: (message, attributes) => write('debug', message, attributes),
    info: (message, attributes) => write('info', message, attributes),
    warn: (message, attributes) => write('warn', message, attributes),
    error: (message, attributes) => write('error', message, attributes),
  }
}
