/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import { Elysia } from 'elysia'
import type { Health } from './app/health.ts'
import type { NotePorts } from './app/notes.ts'
import type { NamedToken } from './app/tokens.ts'
import { bearer } from './http/bearer.ts'
import { healthRoutes } from './http/health.ts'
import { noteRoutes } from './http/notes.ts'
import { problem } from './http/problem.ts'

export type AppDeps<Tx> = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  readonly notes: NotePorts<Tx>
  /** where an unexpected error is told; the answer says nothing about it */
  report(error: unknown): void
}

/** The only paths that need no token; each is compared whole. */
export const PUBLIC_PATHS = ['/health'] as const

function isClientError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return typeof error.status === 'number' && error.status < 500
}

export function createApp<Tx>(deps: AppDeps<Tx>) {
  return (
    new Elysia()
      // Elysia's own 500 names the error's message unless NODE_ENV says production.
      .onError(({ error }) => {
        // A refused request keeps Elysia's own problem document.
        if (isClientError(error)) return undefined
        deps.report(error)
        return problem(500, 'internal_server_error', 'Internal Server Error')
      })
      .use(bearer({ tokens: deps.tokens, publicPaths: PUBLIC_PATHS }))
      .use(healthRoutes(deps.health))
      .use(noteRoutes(deps.notes))
  )
}
