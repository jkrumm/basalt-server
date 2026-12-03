/**
 * Telemetry a test can read: in-memory providers registered as the global ones, so the code under test emits
 * through `basalt-server/telemetry` as it does in production. Records are plain data; nothing is exported.
 */
import {
  context,
  logs,
  propagation,
  trace,
  type Attributes,
  type SeverityNumber,
  type SpanKind,
  type SpanStatus,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type ReadableLogRecord,
} from '@opentelemetry/sdk-logs'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace'

import { idGenerator } from '../telemetry/root-span.ts'

export type RecordedSpan = {
  readonly name: string
  readonly kind: SpanKind
  readonly traceId: string
  readonly spanId: string
  /** absent on a root span */
  readonly parentSpanId: string | undefined
  readonly attributes: Attributes
  readonly status: SpanStatus
  readonly events: readonly { readonly name: string; readonly attributes: Attributes }[]
  /** the tracer's name */
  readonly scope: string
}

export type RecordedLog = {
  readonly body: unknown
  readonly severityNumber: SeverityNumber | undefined
  readonly severityText: string | undefined
  readonly attributes: Readonly<Record<string, unknown>>
  /** of the span that was active when it was emitted */
  readonly traceId: string | undefined
  readonly spanId: string | undefined
  /** the logger's name */
  readonly scope: string
}

export type RecordingTelemetry = {
  /** The spans ended so far, in the order they ended. */
  readonly spans: readonly RecordedSpan[]
  /** The log records emitted so far. */
  readonly logs: readonly RecordedLog[]
  /** Unregisters the providers; `spans` and `logs` keep what they held. */
  stop(): void
}

function recordedSpan(span: ReadableSpan): RecordedSpan {
  const { traceId, spanId } = span.spanContext()
  return {
    name: span.name,
    kind: span.kind,
    traceId,
    spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    attributes: span.attributes,
    status: span.status,
    events: span.events.map((event) => ({ name: event.name, attributes: event.attributes ?? {} })),
    scope: span.instrumentationScope.name,
  }
}

function recordedLog(record: ReadableLogRecord): RecordedLog {
  return {
    body: record.body,
    severityNumber: record.severityNumber,
    severityText: record.severityText,
    attributes: record.attributes,
    traceId: record.spanContext?.traceId,
    spanId: record.spanContext?.spanId,
    scope: record.instrumentationScope.name,
  }
}

function build() {
  const spans = new InMemorySpanExporter()
  const records = new InMemoryLogRecordExporter()
  return {
    spans,
    records,
    tracerProvider: new TracerProvider({
      idGenerator,
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    }),
    loggerProvider: new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter: records })],
    }),
  }
}

// One pair a process: a tracer or logger first used during one recording keeps its provider, so the next
// recording has to register the same one to see what it emits.
let providers: ReturnType<typeof build> | undefined
let recording = false

/**
 * Starts recording. Call it before the code under test creates a meter or emits, and `stop()` in `afterEach` or
 * `afterAll`: one recording at a time, and none beside a `startTelemetry` with an endpoint. Metrics are not recorded.
 */
export function recordingTelemetry(): RecordingTelemetry {
  if (recording) throw new Error('recordingTelemetry: stop() the recording under way first')
  providers ??= build()
  const { spans, records, tracerProvider, loggerProvider } = providers
  if (!trace.setGlobalTracerProvider(tracerProvider)) {
    throw new Error('recordingTelemetry: telemetry is already registered in this process')
  }
  recording = true
  spans.reset()
  records.reset()
  logs.setGlobalLoggerProvider(loggerProvider)
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())

  const read = () => ({
    spans: spans.getFinishedSpans().map(recordedSpan),
    logs: records.getFinishedLogRecords().map(recordedLog),
  })
  let kept: ReturnType<typeof read> | undefined
  return {
    get spans() {
      return (kept ?? read()).spans
    },
    get logs() {
      return (kept ?? read()).logs
    },
    stop() {
      if (kept) return
      kept = read()
      recording = false
      for (const api of [trace, logs, propagation, context]) api.disable()
    },
  }
}
