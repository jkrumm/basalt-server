# Lifecycle drain, OTLP replay and MIGRATING

A failed boot now drains the lifecycle and an explicit stop bounds listener and step waits, so database cleanup and telemetry flushes get their time. `createOtlpSender` replays encoded OTLP records and reports the outcome of each bounded send. A doctor allow can name `paths`, so a one-shot script keeps its `process.exit` while the server entry stays checked. MIGRATING.md covers moving an existing server onto this release.
