# S9, open on 2026-12-08

- `@effect/opentelemetry` 4.1.7 (S8's Effect line) peers on OpenTelemetry SDK 2.x / 0.2xx; its `OtelLogger` fails to
  import here: `Cannot find module '@opentelemetry/api-logs'`. 4.2.0 is the first release whose peers match the pins.
- 4.2.0 clears the seven-day hold on 2026-12-09 04:38 UTC (effect), 04:15 UTC (bridge).
- Then: `cd packages/server && bun add --dev effect@4.2.x @effect/opentelemetry@4.2.x` (the same version for both),
  compare the `@opentelemetry/*` set of `bun.lock` with origin/master (14 packages, one version each, unchanged at 4.1.7),
  add (b) as `logs.test.ts` (OtelLogger on `logs.getLoggerProvider()`, in a request: trace and span id on the record;
  also in a drain step on `startTelemetry`), rerun `bun test packages/server/test/s9`.
- Write `docs/spikes/s9.md` on a branch off master (as `docs/spikes/s7.md`), pull request, `make check`, merge,
  `make deploy` from the main checkout under `factory deploy-lock --project basalt-server`.
- (a), (c), (d) pass on 4.1.7: 7 tests green plus the two of `ambient.test.ts`. The parent read from the ambient context
  held in every case tried, also after a wake from another request's fiber.
