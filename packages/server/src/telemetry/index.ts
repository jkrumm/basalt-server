/**
 * The telemetry bootstrap: traces, logs and metrics on the OpenTelemetry SDK, OTLP over HTTP with protobuf.
 * It registers the global providers, so the packages read them through `@opentelemetry/api`. Nothing patches an
 * import: that does not run on Bun.
 */
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordProcessor,
} from '@opentelemetry/sdk-logs'
export type { LogRecordProcessor, ReadWriteLogRecord } from '@opentelemetry/sdk-logs'
import {
  createAllowListAttributesProcessor,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace'
export type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace'
import { observeEventLoopLag } from './event-loop.ts'
import { reportExports } from './export-report.ts'
import type { MetricLabels } from './metric-labels.ts'
export { parseOtlpHeaders } from './headers.ts'
export { createOtlpSender, type OtlpSendResult, type OtlpSenderOptions } from './sender.ts'
import { telemetryResource, type ResourceOptions } from './resource.ts'
import { idGenerator } from './root-span.ts'
import { spanDefaults } from './span-defaults.ts'
export { dropLogErrorMessages } from './drop-error-messages.ts'
export { startRootSpan, type RootSpanOptions } from './root-span.ts'
export { createLog, type Log, type LogLevel, type LogLine, type LogOptions } from './log.ts'
export { withSpan, type WithSpanOptions } from './span.ts'
import { deltaObservableGauges } from './temporality.ts'

// What a server records its own signals with: the API alone, which does nothing until a provider is registered.
// It comes from here so a server names no `@opentelemetry/*` package and shares the copy the providers are on.
export {
  context,
  logs,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
export type {
  Attributes,
  AttributeValue,
  Context,
  Counter,
  Histogram,
  Logger,
  Meter,
  ObservableGauge,
  Span,
  SpanOptions,
  Tracer,
  UpDownCounter,
} from '@opentelemetry/api'

const METRIC_INTERVAL_MS = 60_000
/** The exporter alone takes up to 10 s against a collector that is gone. */
const SHUTDOWN_BOUND_MS = 1500

export type TelemetryOptions = ResourceOptions & {
  /** The OTLP base URL, without `/v1/...`. Absent or empty: nothing is built. */
  readonly endpoint?: string | undefined
  /** Sent with every export, for the collector's authentication. */
  readonly headers?: Readonly<Record<string, string>> | undefined
  /** How often metrics are collected and sent. Default one minute. */
  readonly metricIntervalMs?: number | undefined
  /** The attribute keys each instrument keeps, by instrument name: any other attribute of it is dropped before export. */
  readonly metricLabels?: MetricLabels | undefined
  /** `false` leaves out the `basalt.event_loop.lag` gauge and its timer. Default on. */
  readonly eventLoopLag?: boolean | undefined
  /** Called in order before the trace exporter, after the package's own: an error span gets `error.type` from its exception first. Does not affect logs or metrics. */
  readonly spanProcessors?: readonly SpanProcessor[] | undefined
  /** Called in order on each log record before the log exporter. Does not affect spans or metrics. */
  readonly logRecordProcessors?: readonly LogRecordProcessor[] | undefined
}

export type Telemetry = {
  /** Sends what is buffered and ends the pipelines. Resolves within 2 s and never rejects. */
  shutdown(): Promise<void>
}

/**
 * Call once, before the code that emits. Throws on a resource the telemetry contract refuses, but only when an
 * endpoint is set: without one nothing is exported, so the resource is not checked and a self-built image boots.
 */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const {
    endpoint,
    headers = {},
    metricIntervalMs = METRIC_INTERVAL_MS,
    metricLabels = {},
  } = options
  if (!endpoint) return { shutdown: () => Promise.resolve() }
  const resource = telemetryResource(options)

  const target = (path: string) => ({
    url: `${endpoint.replace(/\/+$/, '')}/v1/${path}`,
    headers: { ...headers },
  })
  const tracerProvider = new TracerProvider({
    resource,
    idGenerator,
    spanProcessors: [
      spanDefaults(),
      ...(options.spanProcessors ?? []),
      new BatchSpanProcessor({
        exporter: reportExports('traces', new OTLPTraceExporter(target('traces'))),
      }),
    ],
  })
  const loggerProvider = new LoggerProvider({
    resource,
    processors: [
      ...(options.logRecordProcessors ?? []),
      new BatchLogRecordProcessor({
        exporter: reportExports('logs', new OTLPLogExporter(target('logs'))),
      }),
    ],
  })
  const meterProvider = new MeterProvider({
    resource,
    views: Object.entries(metricLabels).map(([instrumentName, keys]) => ({
      instrumentName,
      attributesProcessors: [createAllowListAttributesProcessor([...keys])],
    })),
    readers: [
      new PeriodicExportingMetricReader({
        exporter: reportExports(
          'metrics',
          deltaObservableGauges(new OTLPMetricExporter(target('metrics'))),
        ),
        exportIntervalMillis: metricIntervalMs,
      }),
    ],
  })
  const meter = meterProvider.getMeter('basalt-server')
  meter
    .createObservableGauge('process.uptime', { unit: 's' })
    .addCallback((gauge) => gauge.observe(process.uptime()))
  // The semantic conventions make it an up-down counter: resident set size, one series without attributes.
  meter
    .createObservableUpDownCounter('process.memory.usage', { unit: 'By' })
    .addCallback((counter) => counter.observe(process.memoryUsage().rss))

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(tracerProvider)
  logs.setGlobalLoggerProvider(loggerProvider)
  metrics.setGlobalMeterProvider(meterProvider)
  const stopEventLoopLag = options.eventLoopLag === false ? undefined : observeEventLoopLag(meter)

  const close = async () => {
    // The logger provider ends last: a trace or metric export that fails in this flush still writes its record. What
    // is buffered now is sent at once, so it does not wait on the other two.
    const flushed = Promise.allSettled([
      // `async`, so a provider that throws at once is a rejection here and `shutdown()` never rejects.
      (async () => tracerProvider.shutdown())(),
      (async () => meterProvider.shutdown())(),
      (async () => loggerProvider.forceFlush())(),
    ]).then(() => Promise.allSettled([(async () => loggerProvider.shutdown())()]))
    // Past the bound the export is abandoned, not cancelled.
    const bound = Promise.withResolvers<void>()
    const timer = setTimeout(() => {
      console.error(
        `telemetry: shutdown gave up after ${SHUTDOWN_BOUND_MS} ms, unsent data may be lost`,
      )
      bound.resolve()
    }, SHUTDOWN_BOUND_MS)
    await Promise.race([flushed, bound.promise])
    clearTimeout(timer)
    // After the flush, so the last export still carries the gauge.
    stopEventLoopLag?.()
    for (const api of [trace, logs, metrics, propagation, context]) api.disable()
  }
  let closing: Promise<void> | undefined
  return { shutdown: () => (closing ??= close()) }
}
