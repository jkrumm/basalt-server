/**
 * Deny by default: every request needs a named token unless its path is listed as public.
 *
 * The guard runs in `onRequest`, which Elysia 2 runs for every request before routing, parsing and validation. An
 * unknown path answers 401 and a wrong body is never described to a stranger. It refuses with a `Response`: on
 * 2.0.0-rc.5 an `Error` or `HTTPError` returned from `onRequest` answers 500, and in `onTransform` a returned
 * refusal runs the handler. The `derive` below only reads the name the guard found; it decides nothing. It runs
 * after validation, so a request the route's schema refuses is named by `onCaller` alone.
 */
import { Elysia } from 'elysia'
import { matchToken, type NamedToken } from '../tokens.ts'
import { problemResponse } from './problem.ts'

const SCHEME = /^Bearer +/i

export type BearerOptions = {
  readonly tokens: readonly NamedToken[]
  /** Paths that need no token, each compared whole: `/health` is public, `/health/more` is not. */
  readonly publicPaths: readonly string[]
  /**
   * Told the name of the caller's token, never the token, as the guard accepts a request: before routing, parsing and
   * validation, so a request refused with 400, 404 or 422 is named too. Not called for a refusal or a public path.
   * Called synchronously and not awaited; a throw is answered as the server's own error.
   */
  readonly onCaller?: (accepted: { readonly caller: string; readonly request: Request }) => void
}

export function bearer(options: BearerOptions) {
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
      options.onCaller?.({ caller, request })
      return undefined
    })
    .derive('global', ({ request }) => ({
      /** the name of the caller's token, never the token; absent on a public path */
      caller: callers.get(request),
    }))
}
