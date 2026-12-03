# Lifecycle drain, OTLP replay and MIGRATING

A failed boot now drains the lifecycle and an explicit stop bounds listener and step waits, so database cleanup and telemetry flushes get their time. `createOtlpSender` replays encoded OTLP records and reports the outcome of each bounded send. A one-shot script under `scripts/` keeps its `process.exit` with no allow, and a doctor allow can name `paths` for a one-shot command under `src/` while the server entry stays checked. MIGRATING.md covers moving an existing server onto this release.
