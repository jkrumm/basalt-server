/**
 * Telemetry a test can read: in-memory providers registered as the global ones, so the code under test emits
 * through `basalt-server/telemetry` as it does in production. Records are plain data; nothing is exported.
 */
import {
  context,
  logs,
  metrics,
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
  AggregationTemporality,
  InMemoryMetricExporter,
  DataPointType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricReader,
  type IAttributesProcessor,
} from '@opentelemetry/sdk-metrics'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type Span as SdkSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace'

import type { MetricLabels } from '../telemetry/metric-labels.ts'
import { idGenerator } from '../telemetry/root-span.ts'
import { spanDefaults } from '../telemetry/span-defaults.ts'
import { deltaObservableGauges } from '../telemetry/temporality.ts'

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

export type RecordedHistogram = {
  readonly count: number
  /** absent where the instrument can take negative values */
  readonly sum?: number | undefined
  readonly min?: number | undefined
  readonly max?: number | undefined
  /** `counts` has one entry more than `boundaries` */
  readonly buckets: { readonly boundaries: readonly number[]; readonly counts: readonly number[] }
}

/** One point: an instrument's value for one attribute set. */
export type RecordedMetric = {
  /** the instrument's name */
  readonly name: string
  readonly unit: string
  readonly attributes: Attributes
  /** a histogram's summary; of every other instrument the sum or the last value in this recording */
  readonly value: number | RecordedHistogram
  /** the meter's name */
  readonly scope: string
}

export type RecordingTelemetry = {
  /** Spans started and ended in this recording, in the order they ended. */
  readonly spans: readonly RecordedSpan[]
  /** The log records emitted so far. */
  readonly logs: readonly RecordedLog[]
  /**
   * Collects the metric points of this recording, running the observable callbacks. Read it before `stop()`:
   * it rejects afterwards, and where a callback fails.
   */
  metrics(): Promise<readonly RecordedMetric[]>
  /** Unregisters the providers; `spans` and `logs` keep what they held. */
  stop(): void
}

export type RecordingTelemetryOptions = {
  /** Span hooks run in order before recording; the caller owns processor cleanup. */
  readonly spanProcessors?: readonly SpanProcessor[] | undefined
  /** Run in order on each log record before recording; the caller owns processor cleanup. */
  readonly logRecordProcessors?: readonly LogRecordProcessor[] | undefined
  /** As `startTelemetry`: the attribute keys each listed instrument keeps. `metrics()` drops the rest and merges the points that then match. */
  readonly metricLabels?: MetricLabels | undefined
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

// The SDK cannot reset a meter provider, and the instruments the code kept are bound to the one it has. So each
// measurement carries the number of the recording it was made in, and a read keeps only its own.
const RECORDING = 'basalt_server.recording'
let recordings = 0
/** 0 between two recordings */
let activeRecording = 0

const markRecording: IAttributesProcessor = {
  process: (attributes) => ({ ...attributes, [RECORDING]: activeRecording }),
}

const addBuckets = (a: readonly number[], b: readonly number[]) =>
  a.map((count, index) => count + (b[index] ?? 0))
const both = (
  a: number | undefined,
  b: number | undefined,
  join: (a: number, b: number) => number,
) => (a === undefined ? b : b === undefined ? a : join(a, b))

/** Two points of one instrument whose attributes became equal: sums add, a gauge keeps the later value. */
function mergeValues(
  type: DataPointType,
  first: number | RecordedHistogram,
  next: number | RecordedHistogram,
): number | RecordedHistogram {
  if (typeof first === 'number' || typeof next === 'number') {
    if (typeof first !== 'number' || typeof next !== 'number') return next
    return type === DataPointType.GAUGE ? next : first + next
  }
  return {
    count: first.count + next.count,
    // Absent where the instrument can take negative values: absent in either is absent.
    sum: first.sum === undefined || next.sum === undefined ? undefined : first.sum + next.sum,
    min: both(first.min, next.min, Math.min),
    max: both(first.max, next.max, Math.max),
    buckets: {
      boundaries: first.buckets.boundaries,
      counts: addBuckets(first.buckets.counts, next.buckets.counts),
    },
  }
}

/** The view `startTelemetry` applies, at read: the listed keys of a listed instrument, equal attribute sets merged. */
function applyLabels(
  points: readonly (RecordedMetric & { type: DataPointType })[],
  metricLabels: MetricLabels | undefined,
): RecordedMetric[] {
  const result: RecordedMetric[] = []
  const merged = new Map<string, number>()
  for (const { type, ...point } of points) {
    const keys = metricLabels?.[point.name]
    if (!keys) {
      result.push(point)
      continue
    }
    // In the order the list gives, so two points that differ only in an attribute left out get one id.
    const attributes = Object.fromEntries(
      keys.flatMap((key) => (key in point.attributes ? [[key, point.attributes[key]]] : [])),
    )
    const id = JSON.stringify([point.scope, point.name, attributes])
    const at = merged.get(id)
    const earlier = at === undefined ? undefined : result[at]
    if (at === undefined || !earlier) {
      merged.set(id, result.length)
      result.push({ ...point, attributes })
    } else {
      result[at] = { ...earlier, value: mergeValues(type, earlier.value, point.value) }
    }
  }
  return result
}

async function recordedMetrics(
  reader: MetricReader,
  recording: number,
  metricLabels: MetricLabels | undefined,
): Promise<RecordedMetric[]> {
  const { resourceMetrics, errors } = await reader.collect()
  if (errors.length > 0) {
    throw new AggregateError(errors, 'recordingTelemetry: an observable callback failed')
  }
  const points = resourceMetrics.scopeMetrics.flatMap(({ scope, metrics: collected }) =>
    collected.flatMap(({ descriptor, dataPointType, dataPoints }) =>
      dataPoints.flatMap(({ attributes: { [RECORDING]: madeIn, ...attributes }, value }) =>
        madeIn === recording
          ? [
              {
                name: descriptor.name,
                type: dataPointType,
                unit: descriptor.unit,
                attributes,
                value: value as number | RecordedHistogram,
                scope: scope.name,
              },
            ]
          : [],
      ),
    ),
  )
  return applyLabels(points, metricLabels)
}

function build() {
  const spans = new InMemorySpanExporter()
  const records = new InMemoryLogRecordExporter()
  // An observable gauge as `startTelemetry` exports it: it has only what its callbacks observe now. Counters and
  // histograms stay totals of the recording, so a second read still sees them.
  const exporter = deltaObservableGauges(
    new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
  )
  // Read on demand with `collect()`: the interval is the longest a timer takes, so nothing is exported.
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 2_147_483_647,
  })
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
    reader,
    meterProvider: new MeterProvider({
      readers: [reader],
      views: [
        {
          instrumentName: '*',
          attributesProcessors: [markRecording],
          // Every recording adds its own attribute sets: the default cap would fold later ones into one.
          aggregationCardinalityLimit: Number.MAX_SAFE_INTEGER,
        },
      ],
    }),
  }
}

// One pair a process: a tracer or logger first used during one recording keeps its provider, so the next
// recording has to register the same one to see what it emits.
let providers: ReturnType<typeof build> | undefined
let recording = false

/**
 * Starts recording. Call it before the code under test emits, and `stop()` in `afterEach` or
 * `afterAll`: one recording at a time, and none beside a `startTelemetry` with an endpoint. A meter's instrument
 * made before the first recording stays silent for good.
 */
export function recordingTelemetry(options: RecordingTelemetryOptions = {}): RecordingTelemetry {
  if (recording) throw new Error('recordingTelemetry: stop() the recording under way first')
  providers ??= build()
  const { spans, records, reader, tracerProvider, loggerProvider, meterProvider } = providers
  if (!trace.setGlobalTracerProvider(tracerProvider)) {
    throw new Error('recordingTelemetry: telemetry is already registered in this process')
  }
  recording = true
  activeProcessors = [spanDefaults(), ...(options.spanProcessors ?? [])]
  activeLogProcessors = [...(options.logRecordProcessors ?? [])]
  spans.reset()
  records.reset()
  const recordingNumber = ++recordings
  activeRecording = recordingNumber
  const metersRegistered = metrics.setGlobalMeterProvider(meterProvider)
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
    async metrics() {
      if (!metersRegistered) {
        throw new Error('recordingTelemetry: another meter provider is registered in this process')
      }
      const points = await recordedMetrics(reader, recordingNumber, options.metricLabels)
      // A callback that ran after `stop()` is missing from the points, so a read it crossed has no answer.
      if (kept) throw new Error('recordingTelemetry: read metrics() before stop()')
      return points
    },
    stop() {
      if (kept) return
      kept = read()
      recording = false
      activeProcessors = undefined
      activeLogProcessors = undefined
      activeRecording = 0
      for (const api of [trace, logs, propagation, context]) api.disable()
      if (metersRegistered) metrics.disable()
    },
  }
}
