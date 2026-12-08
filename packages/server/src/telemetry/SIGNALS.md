# A server's own span, metric or log

```ts
import { SpanStatusCode, trace } from 'basalt-server/telemetry'

await trace.getTracer('example-server').startActiveSpan('invoice.render', async (span) => {
  try { await render() } catch (e) { span.setStatus({ code: SpanStatusCode.ERROR }); throw e } finally { span.end() }
})
```

- These are the OpenTelemetry API (`trace`, `metrics`, `logs`, `context`, `propagation`); a log is `logs.getLogger(name).emit({ body })`. Without an endpoint they do nothing.
- **Create a meter (`metrics.getMeter(name).createCounter(...)`) after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good.
- An observable gauge exports only the attribute sets observed in its current callback; stop observing a set to end its series. An omitted series is not a zero: observe zero explicitly when a consumer needs it. No other instrument ends a series: a counter, histogram, up-down counter, observable (up-down) counter or `createGauge` repeats each attribute set until the process ends, so report a count that has to disappear or drop as an observable gauge.
- Names are fixed strings: no id, URL or path in a name. Put no token, address or request body into a body or attribute: nothing redacts by default.
- To scrub before export, `startTelemetry` takes `spanProcessors` for spans and `logRecordProcessors` for log records; neither touches metrics. A log record processor changes the record in `onEmit` and may not keep it for later: `setBody`, `setAttribute(key, value)`, `delete record.attributes[key]`. It sees what `emit` got, the `exception.*` attributes of an `exception` included, and nothing is walked for it: a body or attribute may be a nested object. The resource, the logger's name and a body sent with `createOtlpSender` are not covered. One that throws makes `emit` throw and the record is not exported.

```ts
import { startTelemetry, type LogRecordProcessor } from 'basalt-server/telemetry'

const scrubLogs: LogRecordProcessor = {
  onEmit(record) {
    if (typeof record.body === 'string') record.setBody(scrub(record.body))
    for (const [key, value] of Object.entries(record.attributes)) {
      if (typeof value === 'string') record.setAttribute(key, scrub(value))
    }
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
}
startTelemetry({ ...options, logRecordProcessors: [scrubLogs] })
```
- A dependency with `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json` at this package's version; the server still imports none of it.
