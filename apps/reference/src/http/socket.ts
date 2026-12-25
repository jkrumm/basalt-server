/**
 * The notes as a WebSocket, beside the event stream: `GET /notes/socket` upgrades, and every new note is sent to the
 * open sockets as a text frame `{event, data}`, the first one `ready`. Sockets are served from Bun's native handler,
 * not Elysia's `.ws` (`basalt-server/lifecycle`, WEBSOCKETS.md), so the route only upgrades: the guard runs in
 * `onRequest` before it, as for every route. The server sends and never reads: a frame from a client closes the socket.
 */
import { drainSockets } from 'basalt-server/lifecycle'
import type { Feed } from 'basalt-server/elysia'
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import type { Note } from '../core/notes.ts'
import { answer } from './answer.ts'

/** The WebSocket close code for a frame the server does not take (RFC 6455 "unsupported data"). */
export const UNSUPPORTED_DATA = 1003
/** The code for a client that fell behind the feed's backlog or its socket's buffer. */
export const TOO_SLOW = 1013

export type NoteSockets = {
  /** `websocket` of the listener's options */
  readonly handler: WebSocketHandler<undefined>
  /** the route's upgrade: whether the request became a socket */
  upgrade(request: Request, server: Pick<Server<unknown>, 'upgrade'>): boolean
  /** the drain step: closes every socket with 4002, waits for them to leave, answers how many did not */
  drain(): Promise<number>
}

export function createNoteSockets(feed: Feed<Note>): NoteSockets {
  const sockets = new Set<ServerWebSocket>()
  const open = new Map<ServerWebSocket, AbortController>()

  /** Whether the frame was taken: `0` is Bun dropping it, past the socket's `backpressureLimit`. */
  const send = (socket: ServerWebSocket, event: string, data: unknown) =>
    socket.send(JSON.stringify({ event, data })) !== 0

  async function pump(socket: ServerWebSocket, signal: AbortSignal) {
    const subscription = feed.subscribe(signal)
    try {
      send(socket, 'ready', {})
      for await (const created of subscription.items) {
        if (send(socket, 'note', answer(created))) continue
        // A dropped note is never sent again, so the client is told to reconnect and read the list.
        socket.close(TOO_SLOW, 'the client is too slow')
        return
      }
      // The feed ended with the socket still open: the client fell behind, or the feed was closed.
      if (!signal.aborted) socket.close(TOO_SLOW, 'the feed ended')
    } finally {
      subscription.close()
    }
  }

  return {
    handler: {
      open(socket) {
        sockets.add(socket)
        const stop = new AbortController()
        open.set(socket, stop)
        void pump(socket, stop.signal)
      },
      message(socket) {
        socket.close(UNSUPPORTED_DATA, 'this socket takes no messages')
      },
      close(socket) {
        sockets.delete(socket)
        open.get(socket)?.abort()
        open.delete(socket)
      },
    },
    upgrade: (request, server) => server.upgrade(request, { data: undefined }),
    drain: () => drainSockets(sockets),
  }
}
