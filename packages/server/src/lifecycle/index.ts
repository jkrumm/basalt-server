/**
 * `basalt-server/lifecycle`: what a server does between start and stop. It knows no database: a step is a name and
 * an async function; `drainListener` supports Bun and Node HTTP servers.
 */
export { errorLine } from './error-line.ts'
export { drainListener, type Listener } from './listener.ts'
export {
  DRAIN_CLOSE_CODE,
  drainSockets,
  SOCKETS_BOUND_MS,
  type DrainableSocket,
  type DrainSocketsOptions,
} from './sockets.ts'
export { createHealth, type Health, type HealthReport } from './health.ts'
export {
  createLifecycle,
  DRAIN_DEADLINE_MS,
  type Lifecycle,
  type LifecycleOptions,
} from './lifecycle.ts'
