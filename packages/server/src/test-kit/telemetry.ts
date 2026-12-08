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
  type HrTime,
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
  type LogRecordProcessor,
  type ReadableLogRecord,
  type ReadWriteLogRecord,
} from '@opentelemetry/sdk-logs'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type Span as SdkSpan,
  type SpanProcessor,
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
  /** when the span started and ended, as the SDK clock reads them: [seconds, nanoseconds] */
  readonly startTime: HrTime
  readonly endTime: HrTime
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
  /** Spans started and ended in this recording, in the order they ended. */
  readonly spans: readonly RecordedSpan[]
  /** The log records emitted so far. */
  readonly logs: readonly RecordedLog[]
  /** Unregisters the providers; `spans` and `logs` keep what they held. */
  stop(): void
}

export type RecordingTelemetryOptions = {
  /** Span hooks run in order before recording; the caller owns processor cleanup. */
  readonly spanProcessors?: readonly SpanProcessor[] | undefined
  /** Run in order on each log record before recording; the caller owns processor cleanup. */
  readonly logRecordProcessors?: readonly LogRecordProcessor[] | undefined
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
    startTime: span.startTime,
    endTime: span.endTime,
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

let activeProcessors: readonly SpanProcessor[] | undefined
let activeLogProcessors: readonly LogRecordProcessor[] | undefined

// Cached tracers keep this provider; choose the hooks for the current recording, not the first one.
class RecordingSpanProcessor extends SimpleSpanProcessor {
  readonly #started = new WeakMap<ReadableSpan, readonly SpanProcessor[]>()

  constructor(exporter: InMemorySpanExporter) {
    super({ exporter })
  }

  override onStart(span: SdkSpan, parent: Parameters<SpanProcessor['onStart']>[1]): void {
    if (!activeProcessors) return
    this.#started.set(span, activeProcessors)
    for (const processor of activeProcessors) processor.onStart(span, parent)
  }

  onEnding(span: SdkSpan): void {
    if (!activeProcessors || this.#started.get(span) !== activeProcessors) return
    for (const processor of activeProcessors) processor.onEnding?.(span)
  }

  override onEnd(span: ReadableSpan): void {
    if (!activeProcessors || this.#started.get(span) !== activeProcessors) return
    for (const processor of activeProcessors) processor.onEnd(span)
    super.onEnd(span)
  }
}

// A cached logger keeps this provider too, so the hooks are read at each emit.
class RecordingLogProcessor extends SimpleLogRecordProcessor {
  override onEmit(record: ReadWriteLogRecord): void {
    for (const processor of activeLogProcessors ?? []) processor.onEmit(record)
    super.onEmit(record)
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
      spanProcessors: [new RecordingSpanProcessor(spans)],
    }),
    loggerProvider: new LoggerProvider({
      processors: [new RecordingLogProcessor({ exporter: records })],
    }),
  }
}

// One pair a process: a tracer or logger first used during one recording keeps its provider, so the next
// recording has to register the same one to see what it emits.
let providers: ReturnType<typeof build> | undefined
let recording = false

/**
 * Starts recording. Call it before the code under test emits, and `stop()` in `afterEach` or
 * `afterAll`: one recording at a time, and none beside a `startTelemetry` with an endpoint. Metrics are not recorded.
 */
export function recordingTelemetry(options: RecordingTelemetryOptions = {}): RecordingTelemetry {
  if (recording) throw new Error('recordingTelemetry: stop() the recording under way first')
  providers ??= build()
  const { spans, records, tracerProvider, loggerProvider } = providers
  if (!trace.setGlobalTracerProvider(tracerProvider)) {
    throw new Error('recordingTelemetry: telemetry is already registered in this process')
  }
  recording = true
  activeProcessors = [...(options.spanProcessors ?? [])]
  activeLogProcessors = [...(options.logRecordProcessors ?? [])]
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
      activeProcessors = undefined
      activeLogProcessors = undefined
      for (const api of [trace, logs, propagation, context]) api.disable()
    },
  }
}
