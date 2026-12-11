# Tracing leaves effect, and the helpers arrive

`tracingLayer` now comes from `basalt-server/effect/tracing`, so `basalt-server/effect` needs only `effect` and `elysia`. A server that never used the layer drops `@effect/opentelemetry`; `MIGRATING.md` has the steps.

New helpers: `withSpan` and the `basalt.event_loop.lag` gauge in `basalt-server/telemetry`; `parseEnv` in `basalt-server/env`; `jobLayer` in `basalt-server/effect`; `problemFromError` in `basalt-server/elysia`; `runProcess` in `basalt-server/process`; `openSqlite` in `basalt-server/sqlite` and `startTestSqlite` in `basalt-server/test/sqlite`; `loggingLayer`, `providerTracingLayer` and `underActiveSpan` in `basalt-server/effect/tracing`. `createLifecycle` takes `lingerMs`, which keeps accepting after SIGTERM until a proxy has dropped the server, and `bearer` takes `onCaller`.

The default SSE heartbeat is 5 s instead of 15 s, inside Bun's 10 s idle timeout; a route that passes `heartbeatMs` keeps its value. A drain names each step that takes 500 ms or more (`slowStepMs` sets the threshold).

The event-loop lag gauge runs by default with `startTelemetry`; `eventLoopLag: false` turns it off.
