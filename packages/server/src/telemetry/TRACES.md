# Root spans and recorded telemetry

## A root span on your own trace id

For work that has a stored id (a job, an outbox row), so its trace joins its row.

```ts
import { context, startRootSpan, trace } from 'basalt-server/telemetry'

const span = startRootSpan(trace.getTracer('example-server'), 'job.run', { traceId: jobId.replaceAll('-', '') })
try { await context.with(trace.setSpan(context.active(), span), run) } finally { span.end() }
```

- It has no parent, whatever span is active; spans and logs below `context.with` join it. It takes the options of `startSpan`.
- `traceId` is 32 lowercase hex characters, not all zero, or it throws: a lowercased UUID without its dashes is one. For work with any other id, start a root span with `startSpan(name, { root: true })`.
- Without an endpoint the span records nothing and its ids are zeros.

## Spans, logs and metrics in a test

A test reads what the code emits; it imports no `@opentelemetry/*` and the code needs no test hook.

```ts
import { recordingTelemetry } from 'basalt-server/test'

const telemetry = recordingTelemetry()
await run()
const points = await telemetry.metrics() // before stop()
telemetry.stop() // spans and logs stay readable
expect(telemetry.spans.map((span) => span.name)).toEqual(['job.run'])
```

- `spans` are the ended ones: `name`, `kind`, `traceId`, `spanId`, `parentSpanId`, `attributes`, `status`, `events`, `scope`. `logs` have `body`, `severityNumber`, `severityText`, `attributes`, `traceId`, `spanId`, `scope`. Compare kinds and status codes with `SpanKind` and `SpanStatusCode`.
- One recording at a time, and `stop()` it in `finally` or `afterEach`. It throws beside a `startTelemetry` with an endpoint.
- `metrics()` resolves one point per instrument and attribute set: `name`, `unit`, `attributes`, `value`, `scope`. `value` is a number (the sum, or a gauge's last value, in this recording), or `count`, `sum`, `min`, `max` and `buckets` for a histogram. It runs the observable callbacks, so read it before `stop()`: afterwards it rejects. As in production, create instruments after the first `recordingTelemetry()`: one made earlier stays silent. `metricLabels` (the option of `startTelemetry`) is applied when `metrics()` reads: a listed instrument keeps only its listed attribute keys, and points whose attributes then match are merged (sums add, a gauge keeps its last value, a histogram adds its counts and takes the extremes). Without it every attribute the code gave is there.
- Nothing redacts by default. Pass the same `spanProcessors` and `logRecordProcessors` to `startTelemetry` and `recordingTelemetry` to test what the exporters see, in configured order (`SIGNALS.md` says what they cover). Recording runs the package's own span processor first (the `error.type` default of `startTelemetry`), then the span hooks and `onEmit`; the test owns processor cleanup.
