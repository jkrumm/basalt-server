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
- Names are fixed strings: no id, URL or path in a name. Put no token, address or request body into a body or attribute: nothing redacts by default; `spanProcessors` can scrub spans before export, not logs or metrics.
- A dependency with `@opentelemetry/api` as a peer (pg-boss) needs it in `package.json` at this package's version; the server still imports none of it.
