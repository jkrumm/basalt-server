/**
 * Deny by default: every request needs a named token unless its path is listed as public. Source:
 * argo, `apps/api/src/lib/auth-guard.ts`. A plain plugin; it moves into `basalt-server`.
 *
 * It authenticates in `onRequest`, which runs for every request before routing, parsing and
 * validation, so an unknown path answers 401 and a wrong body is never described to a stranger.
 * The `derive` only reads the name the guard found: Elysia 2 runs `derive` behind validation.
 */
import { Elysia } from 'elysia'
import { matchToken, type NamedToken } from '../app/tokens.ts'
import { problemResponse } from './problem.ts'

const SCHEME = /^Bearer +/i

export function bearer(options: {
  readonly tokens: readonly NamedToken[]
  readonly publicPaths: readonly string[]
}) {
  const publicPaths = new Set(options.publicPaths)
  const callers = new WeakMap<Request, string>()
  return new Elysia()
    .onRequest((context) => {
      const { request } = context
      // The path the router matches on, which the hook's type leaves out. Without it, nothing is public.
      if ('path' in context && typeof context.path === 'string' && publicPaths.has(context.path)) {
        return undefined
      }
      const header = request.headers.get('authorization') ?? ''
      const caller = SCHEME.test(header)
        ? matchToken(options.tokens, header.replace(SCHEME, ''))
        : undefined
      if (caller === undefined) {
        return problemResponse(
          {
            status: 401,
            type: 'unauthorized',
            title: 'Unauthorized',
            detail: 'A valid bearer token is required.',
          },
          { 'www-authenticate': 'Bearer' },
        )
      }
      callers.set(request, caller)
      return undefined
    })
    .derive('global', ({ request }) => ({
      /** the name of the caller's token, never the token; absent on a public path */
      caller: callers.get(request),
    }))
}
