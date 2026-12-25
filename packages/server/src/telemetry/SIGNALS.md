# A server's own span, metric or log

```ts
import { withSpan } from 'basalt-server/telemetry'

await withSpan('invoice.render', { attributes: { 'invoice.format': 'pdf' } }, async (span) => {
  span.setAttribute('invoice.pages', await render())
})
```

- `withSpan(name, { attributes?, kind? }, fn)` resolves what `fn` returns. The span is a child of the active one and is active inside `fn`; it ends when `fn` settles. A throw is recorded as an exception, sets `error.type` to the error's name, or its class name where the name is only "Error" (`_OTHER` for a value that is no `Error`) and the status to error without a message, and is rethrown. `recordException: false` in the options records no exception event, for an error whose text may hold a secret; `error.type` and the status stay. Effect code uses `Effect.withSpan`.

| Metric | Instrument | Unit | Attributes | Emitted by |
|-|-|-|-|-|
| `process.uptime` | observable gauge | s | | `startTelemetry` |
| `process.memory.usage` | observable up-down counter | By | | `startTelemetry`; the resident set size |
| `basalt.event_loop.lag` | observable gauge | ms | | `startTelemetry`; `eventLoopLag: false` turns it off |
| `basalt.job.runs` | counter | | `job`, `outcome` (`ok` or `error`) | `jobLayer`; `startJob` and `runJob` (`basalt-server/job`) |
| `basalt.job.duration` | histogram | ms | `job` | `jobLayer`; `startJob` and `runJob` (`basalt-server/job`) |

Logs: `createLifecycle` writes the drain, a slow or failed step, a failed boot and a crash as records on the logger `basalt-server/lifecycle` (`basalt.lifecycle.event`; `src/lifecycle/DRAIN.md`).

A trace or metric export that fails writes a WARN record on the logger `basalt-server/telemetry`: body `telemetry: <signal> export failed`, `basalt.telemetry.signal` (`traces` or `metrics`), `error.type` (the HTTP status or the error code, else the exporter's fixed text, such as `Request timed out`) and `basalt.telemetry.failures` (failures since the last record). One a signal in ten minutes, beside the stderr line; neither names the endpoint, a header or the collector's answer. A failed log export is the stderr line only, so it cannot feed itself. The line that an export works again goes to stdout. A `logRecordProcessors` entry sees the record.

`basalt.event_loop.lag` is the latest a 1 s timer fired since the previous collection, so one stall shows however long the interval is. `jobLayer` (`basalt-server/effect`) emits the two `basalt.job.*` instruments, once a run (none for a run a drain ends under `interruptible`); a job without Effect is `startJob` of `basalt-server/job`, which emits the same two instruments and names, one root span `job.<name>` a run. Attribute values are fixed strings, never an id.

`runProcess` (`basalt-server/process`) runs in a span `process.run` with `process.executable.name` (the program's file name), `process.exit.code` (absent when a signal ended it) and `basalt.process.timed_out`. Its status is error on a timeout or anything but exit 0. No argument goes into it.

`requestSpan` (`basalt-server/elysia`) sets the boolean `basalt.http.stream` on the server span of a streamed response (an SSE or chunked body). That span lasts as long as the stream, so a latency read leaves a span with it out.

- These are the OpenTelemetry API (`trace`, `metrics`, `logs`, `context`, `propagation`); a log line is `createLog({ scope }).info(message, attributes)`, which writes the console line and one record in the active trace (`false` as `console` writes the record alone, a function writes the line itself; an `Error` attribute becomes `exception.*`). Effect code logs with `Effect.log` under `loggingLayer`. Without an endpoint the signals do nothing and a log keeps its console line.
- **Create a meter (`metrics.getMeter(name).createCounter(...)`) after `startTelemetry`**, never at module top level (imports run first): an instrument made earlier stays silent for good.
- An observable gauge exports only the attribute sets observed in its current callback; stop observing a set to end its series. An omitted series is not a zero: observe zero explicitly when a consumer needs it. A counter, histogram or observable counter is exported as the change since the last export (delta temporality), so what a process counts before its first export is not lost: read it in a store by summing, not by growth between samples. An up-down counter, observable up-down counter or `createGauge` repeats each attribute set until the process ends, so report a count that has to disappear or drop as an observable gauge.
- Names are fixed strings: no id, URL or path in a name (a database span is named by its statement's tables, so keep a per-tenant or per-id table name out of a server's schema). Put no token, address or request body into a body or attribute: nothing redacts by default.
- Every signal's resource carries `telemetry.sdk.*`, `telemetry.distro.name` (`basalt-server`) and `telemetry.distro.version` (the installed release; left out where the package's manifest is not beside its source, as in a bundle), and `process.runtime.name` and `process.runtime.version` (`bun` or `nodejs`), so a query groups servers by SDK, package and runtime.
- An error span with no `error.type` leaves with the `exception.type` of its first exception event that has a non-empty one (an Effect failure's class name, or the error's `code` when the SDK took one); a set `error.type` is never overwritten, and a `spanProcessors` entry already sees it.
- A database span (`db.system.name` and `db.query.text`, as `basalt-server/effect/db` starts it) is named by `db.query.summary`, the operations and their targets in order (`SELECT notes`, `INSERT shipping_details SELECT orders`), and carries it and `db.operation.name` (the first operation) beside `db.query.text`, which is unchanged. The summary holds keywords and identifiers only, never a literal; a text of more than one statement (a batch) has none. A span is renamed only from the name Effect gives it (`db.namespace`, else the server address, else `db.system.name`), so a name a server chose stays, and `db.operation.name` and `db.query.summary` already set are kept. A transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`) has no text and keeps its name and its `db.operation.name`.
- `logRecordProcessors: [dropLogErrorMessages]` (`basalt-server/telemetry`) keeps error messages off the collector: a record leaves without `exception.message`, and with `exception.stacktrace` cut to its frame lines; `exception.type` stays. It covers `Effect.log` of a cause under `loggingLayer`, an `Error` attribute of `createLog` and the lifecycle's records. Not covered: a message written into a body or another attribute (log a cause, `Effect.logError('failed', cause)`, or `log.error('failed', { error })`, never `failed: ${message}`), an `Error` passed to `Effect.log` (it becomes the body), a cause's or a second error's message line written like a frame, the console lines, and spans.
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
