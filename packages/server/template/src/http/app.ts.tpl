/** The Elysia root: the span, the error answer, the guard, the routes. Everything arrives as an argument. */
import type { Run } from 'basalt-server/effect'
import { bearer, requestSpan, type NamedToken } from 'basalt-server/elysia'
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import type { AppServices } from '../services/layer.ts'
import { healthRoutes } from './health.ts'
import { errorProblem } from './problem.ts'
import { upstreamRoutes } from './upstream.ts'

export type AppDeps = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  /** runs a program of the services, bound to the process's runtime */
  readonly run: Run<AppServices>
  /** where an unexpected error is told; the answer says nothing about it */
  readonly report: (error: unknown) => void
}

/** The only paths that need no token; each is compared whole. */
const PUBLIC_PATHS = ['/health'] as const

export function createApp(deps: AppDeps) {
  return (
    new Elysia()
      // First: the span wraps the whole request. /health is probed every few seconds and traced never.
      .use(requestSpan({ ignorePaths: PUBLIC_PATHS }))
      // Every error answers one shape; Elysia's own would name the message and the schema outside production.
      .onError(({ error }) => errorProblem(error, deps.report))
      .use(bearer({ tokens: deps.tokens, publicPaths: PUBLIC_PATHS }))
      .use(healthRoutes(deps.health))
      .use(upstreamRoutes(deps.run))
  )
}
