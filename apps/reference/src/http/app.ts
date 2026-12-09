/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import { bearer, requestSpan, type Feed, type NamedToken } from 'basalt-server/elysia'
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import type { Note } from '../core/notes.ts'
import type { AppServices } from '../services/layer.ts'
import { healthRoutes } from './health.ts'
import { noteRoutes } from './notes.ts'
import { openApiRoutes } from './openapi.ts'
import { errorProblem } from './problem.ts'
import type { Run } from 'basalt-server/effect'

export type AppDeps = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  /** runs a program of the services, bound to the process's runtime */
  readonly run: Run<AppServices>
  /** new notes, told to the open event streams */
  readonly feed: Feed<Note>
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
    .use(bearer({ tokens: deps.tokens, publicPaths: PUBLIC_PATHS }))
    .use(healthRoutes(deps.health))
    .use(noteRoutes(deps))
  return app.use(openApiRoutes(() => app))
}

/** What a same-repo TypeScript caller builds its Eden client from. */
export type App = ReturnType<typeof createApp>
