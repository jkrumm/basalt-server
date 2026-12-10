# Lifecycle: boot, drain and health

- A failed boot step prints `boot failed at "<name>": <message>`, drains registered steps, and exits 1. Register telemetry as soon as it starts with `{ last: true }` to flush after ordinary steps even on a failed boot. Each group runs in registration order.
- SIGTERM and SIGINT exit 0 after draining (1 if a step failed). An uncaught exception or unhandled rejection drains and exits 1; a custom `console.error(line, cause)` receives the original crash value. Use `lifecycle.stop(reason, exitCode?)` instead of signaling yourself. An explicit exit code overrides failed steps, not a crash, failed boot, or the overall deadline.
- `onDrain(name, run, { timeoutMs })` logs a named timeout and continues to the next step. It does not cancel the underlying work; use it only where later steps can safely run if the timed-out work is still pending.
- A step that takes 500 ms or more (`slowStepMs`; 0 names every step) prints `drain: step "<name>" took <N> ms` before the next one starts, beside the total in `drained in <N> ms`. A failed step prints only its failure line.
- After 20 s (`deadlineMs`) it exits 1 naming the running step: give the supervisor 30 s.
- `/health` answers `{ status, version, reasons }`: 200 `ok` or `degraded`, 503 `draining`. It reads memory only: probe a dependency in the background and call `lifecycle.health.setReason(key, code | null)`, with a fixed code, never an error message.
- `drainListener(server, graceMs?, boundMs?)` gives Bun up to `graceMs` (default 5 s) with admission still open, then waits up to `boundMs` (default 5 s) before forcing active connections closed. A Node HTTP server stops accepting immediately and uses only `boundMs`. Leave room in the overall deadline for later steps.
