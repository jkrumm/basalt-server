/**
 * Deny by default: every request needs a named token, or the server's own second door (`authenticate`), unless its
 * path is listed as public, or `guardedPrefixes` is set and the path is outside all of them.
 *
 * The guard runs in `onRequest`, which Elysia 2 runs for every request before routing, parsing and validation. An
 * unknown path answers 401 and a wrong body is never described to a stranger. It refuses with a `Response`: on
 * 2.0.0-rc.5 an `Error` or `HTTPError` returned from `onRequest` answers 500, and in `onTransform` a returned
 * refusal runs the handler. It also sets `set.status`, which a returned `Response` leaves at 200 for an
 * `onAfterResponse` access log. The `derive` below only reads the name the guard found; it decides nothing. It runs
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
   * The parts of the tree the guard covers, for a server that also serves what anyone may load: `['/api']` covers
   * `/api` and `/api/...`, and every route outside is public. Compared with the path the router matches on, so
   * case and percent-encoding count as they do there. `publicPaths` still opens a whole path inside. Default:
   * everything. An empty list, or a prefix that is not a plain path (`/api/*`), is refused at boot.
   */
  readonly guardedPrefixes?: readonly string[]
  /**
   * The second door, a cookie session say: the caller's name, or `undefined` to refuse. Asked on a path that is not
   * public and only when no valid bearer token is presented. It runs before routing, so it reads the request's URL,
   * method and headers, never the body. Synchronous; a throw is answered as the server's own error. A cookie is sent
   * by the browser on its own, so the same-origin check is the hook's. `tokens` may be empty when this is set.
   */
  readonly authenticate?: (request: Request) => string | undefined
  /**
   * Told the caller's name, never the token, as the guard accepts a request: before routing, parsing and
   * validation, so a request refused with 400, 404 or 422 is named too. Not called for a refusal or a public path.
   * Called synchronously and not awaited; a throw is answered as the server's own error.
   */
  readonly onCaller?: (accepted: { readonly caller: string; readonly request: Request }) => void
}

/** A prefix the router's path can never start with would leave its routes open, so it is refused at boot. */
function guardedBy(prefixes: readonly string[] | undefined): (path: string) => boolean {
  if (prefixes === undefined) return () => true
  if (prefixes.length === 0) throw new Error('bearer: guardedPrefixes is empty')
  const roots = prefixes.map((prefix) => {
    const plain =
      prefix.startsWith('/') &&
      !prefix.includes('//') &&
      !prefix.includes('*') &&
      !prefix.includes('/:') &&
      new URL(`http://localhost${prefix}`).pathname === prefix
    if (!plain) throw new Error(`bearer: guardedPrefixes entry "${prefix}" is not a plain path`)
    return prefix.replace(/\/$/, '')
  })
  return (path) => roots.some((root) => path === root || path.startsWith(`${root}/`))
}

export function bearer(options: BearerOptions) {
  const guards = guardedBy(options.guardedPrefixes)
  const publicPaths = new Set(options.publicPaths)
  const callers = new WeakMap<Request, string>()
  return new Elysia()
    .onRequest((context) => {
      const { request } = context
      // The path the router matches on, which the hook's type leaves out. Missing or unreadable, it is guarded.
      const path = 'path' in context ? context.path : undefined
      if (typeof path === 'string' && path.startsWith('/')) {
        if (publicPaths.has(path) || !guards(path)) return undefined
      }
      const header = request.headers.get('authorization') ?? ''
      const token = SCHEME.test(header)
        ? matchToken(options.tokens, header.replace(SCHEME, ''))
        : undefined
      const caller = token ?? options.authenticate?.(request)
      // Only a name admits: a hook typed loosely may hand back `null`, `false`, `''` or a promise.
      if (typeof caller !== 'string' || caller === '') {
        context.set.status = 401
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
      /** the caller's name (a token's, or `authenticate`'s), never the token; absent on a public or unguarded path */
      caller: callers.get(request),
    }))
}
