# Sending encoded records

For a body that already has its own resource, IDs and timestamps: a browser's OTLP body your route received, or a replay.

```ts
import { createOtlpSender, parseOtlpHeaders } from 'basalt-server/telemetry'

const sender = createOtlpSender({ endpoint, headers: parseOtlpHeaders(value), timeoutMs: 10_000, maxInFlight: 8, maxBodyBytes: 2 * 1024 * 1024 })
const result = await sender.send({ signal: 'traces', encoding: 'protobuf', body: await request.arrayBuffer(), contentEncoding: request.headers.get('content-encoding') })
```

- `encoding` is `'json'` (a string or bytes) or `'protobuf'` (bytes); `signal` is `'traces'`, `'logs'` or `'metrics'`.
- The request carries your `headers`, `content-type` and `content-encoding`, and no header of the client.
- A body over `maxBodyBytes` is `too_large`. The option has no default: set it on a relay. It counts bytes you have already read, so bound the read too (`maxRequestBodySize`).
- Count the returned `outcome`. `timeout` and `unreachable` carry `error`, the fetch error's message, to log. `accepted` means HTTP 2xx. Where the collector's response reports a partial success (JSON where its `content-type` is `application/json`, else protobuf; at most 64 KiB read), the result also has `rejected`, the records it refused, and `rejectedMessage`, its message cut at 200 characters: count those too. A response that says nothing, or does not decode, is plain `accepted`.
- The sender does not queue, follow redirects or retry.
- The route, its rate limit and the payload shape stay in the app.
