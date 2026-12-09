/** The one route: it runs a program of the services and answers its value. */
import type { Run } from 'basalt-server/effect'
import { Elysia, t } from 'elysia'
import type { AppServices } from '../services/layer.ts'
import { checkUpstream } from '../services/upstream.ts'
import { guardedProblems, Problem } from './problem.ts'

export function upstreamRoutes(run: Run<AppServices>) {
  return new Elysia().get(
    '/upstream',
    { response: { 200: t.Object({ status: t.Number() }), 502: Problem, ...guardedProblems } },
    ({ request }) => run(checkUpstream(), request),
  )
}
