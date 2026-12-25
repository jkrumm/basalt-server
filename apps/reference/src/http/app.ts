/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import {
  bearer,
  healthRoutes,
  readSignedCookie,
  requestSpan,
  type Feed,
  type NamedToken,
} from 'basalt-server/elysia'
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import type { Note } from '../core/notes.ts'
import type { AppServices } from '../services/layer.ts'
import { noteRoutes } from './notes.ts'
import { openApiRoutes } from './openapi.ts'
import { isForeign } from './origin.ts'
import { errorProblem } from './problem.ts'
import { relayRoutes, RELAY_MAX_BODY_BYTES } from './relay.ts'
import type { NoteSockets } from './socket.ts'
import type { OtlpSender } from './relay.ts'
import type { Run } from 'basalt-server/effect'

export type AppDeps = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  /** a second door: the `session` cookie, signed by Elysia with this secret, names the caller it holds; without it only a token admits */
  readonly sessionSecret?: string | undefined
  /** runs a program of the services, bound to the process's runtime */
  readonly run: Run<AppServices>
  /** new notes, told to the open event streams */
  readonly feed: Feed<Note>
  /** the notes' WebSocket; its `handler` goes into the listener's options (`listenOptions`) */
  readonly sockets: NoteSockets
  /** forwards a browser's OTLP body to the collector; without it the relay answers 503 */
  readonly relay?: OtlpSender | undefined
  /** a quiet event stream's comment line; default the package's */
  readonly heartbeatMs?: number
  /** where an unexpected error is told; the answer says nothing about it */
  readonly report: (error: unknown) => void
}

/** The only paths that need no token; each is compared whole. */
const PUBLIC_PATHS = ['/health'] as const

export function createApp(deps: AppDeps) {
  const app = new Elysia()
    // First: the span wraps the whole request. /health is probed every few seconds and traced never.
    .use(requestSpan({ ignorePaths: ['/health'] }))
    // Every error answers one shape; Elysia's own would name the message and the schema outside production.
    .onError(({ error }) => errorProblem(error, deps.report))
    .use(
      bearer({
        tokens: deps.tokens,
        publicPaths: PUBLIC_PATHS,
        // A foreign request, and a tampered or absent cookie, answer `undefined`, which the guard refuses with 401.
        authenticate: (request) =>
          deps.sessionSecret === undefined || isForeign(request)
            ? undefined
            : readSignedCookie(request, { name: 'session', secrets: deps.sessionSecret }),
      }),
    )
    .use(healthRoutes(deps.health))
    .use(noteRoutes(deps))
    .use(relayRoutes(deps.relay))
  return app.use(openApiRoutes(() => app))
}

/** What `app.listen` takes besides the port: the socket handler, and the largest body the app reads. */
export const listenOptions = (sockets: NoteSockets) => ({
  websocket: sockets.handler,
  maxRequestBodySize: RELAY_MAX_BODY_BYTES * 2,
})

/** What a same-repo TypeScript caller builds its Eden client from. */
export type App = ReturnType<typeof createApp>
