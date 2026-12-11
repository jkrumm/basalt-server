# The telemetry packages are yours to declare

`basalt-server` depends on `@opentelemetry/api` only: the OpenTelemetry SDK, its exporters and `typebox` are optional peers, so a project that imports only `basalt-server/effect/tracing` no longer installs a second telemetry stack. A server declares them itself after the upgrade; `MIGRATING.md` has the one command.
