# Telemetry without code of your own

A server gets more from the package with no code of its own. A failed span carries `error.type`: the class of its first exception, or the status code of a returned 5xx. Every signal's resource names the SDK, the package and the runtime, so a query can tell which servers run which release. `startTelemetry` reports `process.memory.usage`, so a leak shows as a series rather than a restart. `createLifecycle` writes its drain, slow or failed steps, failed boot and crash as log records, and the server span of a streamed response carries `basalt.http.stream`. An ignored request leaves no root trace of its own.

Check one behaviour: `HttpClientLive` retries a write only when it is safe to send twice. GET, HEAD, OPTIONS, PUT and DELETE keep their retries, and a POST or PATCH keeps them only with an `idempotency-key` header. `retryNonIdempotent: true` restores the old behaviour.
