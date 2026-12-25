import { SeverityNumber } from '@opentelemetry/api'
import type { Server } from 'node:http'

import { record } from './record.ts'

/** How long the listener stays open for the requests in flight, so a probe still reads the 503. */
const OPEN_GRACE_MS = 5_000
const POLL_MS = 20

/** What of `Bun.serve`'s server the step uses. */
export type Listener = {
  readonly pendingRequests: number
  readonly pendingWebSockets?: number
  stop(closeActiveConnections?: boolean): unknown
}

/**
 * Waits for the requests in flight while still accepting, at most `graceMs` so that steady traffic cannot hold
 * the drain, then stops accepting and waits for the rest. `boundMs` caps the wait after closing admission,
 * then requests that the runtime force-close active HTTP connections.
 * A forced close is recorded with what still held the listener.
 * Node HTTP stops accepting immediately and uses its close callback instead of polling.
 */
export async function drainListener(
  server: Listener | Server,
  graceMs = OPEN_GRACE_MS,
  boundMs = OPEN_GRACE_MS,
): Promise<void> {
  if (!('pendingRequests' in server)) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        // Node counts connections, not requests; the count is taken before the close.
        server.getConnections((error, connections) => {
          if (!error) recordForced(`open connections: ${connections}`, { connections })
        })
        server.closeAllConnections()
        resolve()
      }, boundMs)
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      server.closeIdleConnections()
    })
    return
  }
  const until = performance.now() + graceMs
  while (server.pendingRequests > 0 && performance.now() < until) await Bun.sleep(POLL_MS)
  const closing = server.stop(false)
  const deadline = performance.now() + boundMs
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const graceful = await Promise.race([
      Promise.all([closing, waitForRequests(server, deadline)]).then(([, ready]) => ready),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), boundMs)
      }),
    ])
    if (!graceful) {
      const { pendingRequests: requests, pendingWebSockets: sockets = 0 } = server
      recordForced(`pending requests: ${requests}, sockets: ${sockets}`, { requests, sockets })
      void Promise.resolve(server.stop(true)).catch(() => {})
    }
  } finally {
    clearTimeout(timer)
  }
}

function recordForced(held: string, counts: Record<string, number>) {
  record(
    'drain.listener.forced',
    SeverityNumber.WARN,
    `drain: listener closed by force, ${held}`,
    () =>
      Object.fromEntries(
        Object.entries(counts).map(([name, count]) => [`basalt.lifecycle.pending_${name}`, count]),
      ),
  )
}

async function waitForRequests(server: Listener, deadline: number): Promise<boolean> {
  while (server.pendingRequests > 0 && performance.now() < deadline) {
    await Bun.sleep(Math.min(POLL_MS, Math.max(0, deadline - performance.now())))
  }
  return server.pendingRequests === 0
}
