/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import type { NotePorts } from './app/notes.ts'
import type { NamedToken } from './app/tokens.ts'
import { bearer } from './http/bearer.ts'
import { healthRoutes } from './http/health.ts'
import { noteRoutes } from './http/notes.ts'
import { openApiRoutes } from './http/openapi.ts'
import { errorProblem } from './http/problem.ts'

export type AppDeps<Tx> = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  readonly notes: NotePorts<Tx>
  /** where an unexpected error is told; the answer says nothing about it */
  readonly report: (error: unknown) => void
}

/** The only paths that need no token; each is compared whole. */
export const PUBLIC_PATHS = ['/health'] as const

export function createApp<Tx>(deps: AppDeps<Tx>) {
  const app = new Elysia()
    // Every error answers one shape; Elysia's own would name the message and the schema outside production.
    .onError(({ error }) => errorProblem(error, deps.report))
    .use(bearer({ tokens: deps.tokens, publicPaths: PUBLIC_PATHS }))
    .use(healthRoutes(deps.health))
    .use(noteRoutes(deps.notes))
  return app.use(openApiRoutes(() => app))
}

/** What a same-repo TypeScript caller builds its Eden client from. */
export type App = ReturnType<typeof createApp<unknown>>
