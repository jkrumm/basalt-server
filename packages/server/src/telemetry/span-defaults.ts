/**
 * The package's own span processor: what every span of a server gets before a processor of the server's own
 * sees it, and before the exporter does.
 */
import { SpanStatusCode } from '@opentelemetry/api'
import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace'

import { sqlSummary } from './sql-summary.ts'

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** The name Effect's `SpanNameGenerator` gives a statement: `db.namespace`, else the server address, else the system. */
function effectSpanName(span: Span): string {
  const { attributes } = span
  const namespace = attributes['db.namespace']
  if (isText(namespace)) return namespace
  const address = attributes['server.address']
  if (isText(address)) {
    const port = attributes['server.port']
    return port === undefined ? address : `${address}:${String(port)}`
  }
  const system = attributes['db.system.name']
  return isText(system) ? system : 'sql.execute'
}

/**
 * A database span (`db.system.name` and a `db.query.text`) without `db.query.summary` gets it, built from the text, and
 * `db.operation.name` when that is unset (a transaction control or a batch keeps its own). A span still named as
 * Effect names it is renamed to the summary; a name a server chose stays. A text of more than one statement, as a
 * batch's is, has no summary and changes nothing.
 */
function summarizeDatabaseSpan(span: Span): void {
  const { attributes } = span
  const text = attributes['db.query.text']
  if (
    typeof text !== 'string' ||
    !isText(attributes['db.system.name']) ||
    attributes['db.query.summary'] !== undefined
  ) {
    return
  }
  const result = sqlSummary(text)
  if (result === undefined) return
  const named = span.name === effectSpanName(span)
  span.setAttribute('db.query.summary', result.summary)
  if (attributes['db.operation.name'] === undefined) {
    span.setAttribute('db.operation.name', result.operation)
  }
  if (named) span.updateName(result.summary)
}

/** An error span without `error.type` takes it from its first exception event with a non-empty `exception.type`. */
function defaultErrorType(span: Span): void {
  if (span.status.code !== SpanStatusCode.ERROR || span.attributes['error.type'] !== undefined)
    return
  for (const event of span.events) {
    if (event.name !== 'exception') continue
    const type = event.attributes?.['exception.type']
    if (typeof type !== 'string' || type === '') continue
    span.setAttribute('error.type', type)
    return
  }
}

/**
 * An error span without `error.type` takes it from the first exception event whose `exception.type` is a
 * non-empty string; the SDK sets that to the error's `code` when it has one, else its name. An `error.type` already
 * set is never overwritten, and no other attribute and no status message is touched. A database span is summarized
 * (`summarizeDatabaseSpan`).
 */
export function spanDefaults(): SpanProcessor {
  return {
    // Runs before the span is marked ended, so `setAttribute` and `updateName` still take.
    onEnding(span: Span) {
      summarizeDatabaseSpan(span)
      defaultErrorType(span)
    },
    onStart() {},
    onEnd() {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }
}
