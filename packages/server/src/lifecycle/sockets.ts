/** The close code a client reads as "this server is draining: reconnect elsewhere, after a uniform 0 to 2 s delay". */
export const DRAIN_CLOSE_CODE = 4002
/** How long `drainSockets` waits for the sockets to report closed. */
export const SOCKETS_BOUND_MS = 5_000
const POLL_MS = 20

/** What of a WebSocket the step uses: `ServerWebSocket` from `Bun.serve` fits. */
export type DrainableSocket = {
  close(code?: number, reason?: string): unknown
}

export type DrainSocketsOptions = {
  /** default `DRAIN_CLOSE_CODE` (4002) */
  readonly code?: number
  readonly reason?: string
  /** how long to wait for the set to empty; default 5 s */
  readonly boundMs?: number
}

/**
 * Closes every tracked socket with a close code, then waits until the set is empty (the server's `close` handler
 * deletes each socket) or `boundMs` has passed. Resolves with the number still open, so a server can log it; the
 * following `drainListener` step and the drain deadline end what is left. Keep the set in `open` and `close`,
 * never in the drain: a socket that opens during the drain is closed on the next pass.
 */
export async function drainSockets(
  sockets: Set<DrainableSocket>,
  {
    code = DRAIN_CLOSE_CODE,
    reason = 'server draining',
    boundMs = SOCKETS_BOUND_MS,
  }: DrainSocketsOptions = {},
): Promise<number> {
  const until = performance.now() + boundMs
  while (sockets.size > 0 && performance.now() < until) {
    for (const socket of sockets) {
      try {
        socket.close(code, reason)
      } catch {
        // a socket already closing still reports through the close handler
      }
    }
    await Bun.sleep(POLL_MS)
  }
  return sockets.size
}
