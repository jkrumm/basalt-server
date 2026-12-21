/**
 * Deny by default: every request needs a named token, or the server's own second door (`authenticate`), unless its
 * path is listed as public (`publicPaths`, `publicPrefixes`), or `guardedPrefixes` is set and the path is outside all of them.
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

type HeadersInput = ConstructorParameters<typeof Headers>[0]

/** What `authenticate` answers: a name, `undefined`, or a name (or `undefined`) with response headers. */
export type Door =
  | string
  | undefined
  | { readonly caller: string | undefined; readonly headers?: HeadersInput }

/** The parts of an answer the guard reads; anything but a name refuses. */
function opened(answer: unknown): { caller: unknown; headers: Headers | undefined } {
  if (typeof answer !== 'object' || answer === null) return { caller: answer, headers: undefined }
  const { caller, headers } = answer as { caller?: unknown; headers?: HeadersInput }
  return { caller, headers: headers === undefined ? undefined : new Headers(headers) }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
}

export type BearerOptions = {
  readonly tokens: readonly NamedToken[]
  /** Paths that need no token, each compared whole: `/health` is public, `/health/more` is not. */
  readonly publicPaths: readonly string[]
  /**
   * Subtrees that need no token, for a wildcard or parameter route (`/api/auth/*`, `/api/s/:share`) inside a
   * guarded prefix: `['/api/auth', '/api/s']` opens `/api/auth`, `/api/auth/...`, `/api/s` and `/api/s/...`, with
   * no name and no `authenticate` call, while the rest of `/api` stays denied. Compared like `guardedPrefixes`.
   * A prefix that is not a plain path (`/api/*`), or the root `/`, is refused at boot. Default: none.
   */
  readonly publicPrefixes?: readonly string[]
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
   * method and headers, never the body. It may be async (a session looked up in a database), and it may answer
   * `{ caller, headers }` to hand response headers back, a refreshed or cleared `Set-Cookie` say: they are set on
   * the answer, a refusal included. A rejection or a throw is answered as the server's own error. A cookie is sent
   * by the browser on its own, so the same-origin check is the hook's. `tokens` may be empty when this is set.
   */
  readonly authenticate?: (request: Request) => Door | Promise<Door>
  /**
   * Told the caller's name, never the token, as the guard accepts a request: before routing, parsing and
   * validation, so a request refused with 400, 404 or 422 is named too. Not called for a refusal or a public path.
   * Called synchronously and not awaited; a throw is answered as the server's own error.
   */
  readonly onCaller?: (accepted: { readonly caller: string; readonly request: Request }) => void
}

/** A prefix the router's path can never start with would leave its routes open, so it is refused at boot. */
function rootsOf(option: string, prefixes: readonly string[]): string[] {
  return prefixes.map((prefix) => {
    const plain =
      prefix.startsWith('/') &&
      !prefix.includes('//') &&
      !prefix.includes('*') &&
      !prefix.includes('/:') &&
      new URL(`http://localhost${prefix}`).pathname === prefix
    if (!plain) throw new Error(`bearer: ${option} entry "${prefix}" is not a plain path`)
    return prefix.replace(/\/$/, '')
  })
}

function within(roots: readonly string[]): (path: string) => boolean {
  return (path) => roots.some((root) => path === root || path.startsWith(`${root}/`))
}

function guardedBy(prefixes: readonly string[] | undefined): (path: string) => boolean {
  if (prefixes === undefined) return () => true
  if (prefixes.length === 0) throw new Error('bearer: guardedPrefixes is empty')
  return within(rootsOf('guardedPrefixes', prefixes))
}

/** The root `/` would open the whole tree, so it is refused at boot. */
function publicBy(prefixes: readonly string[] | undefined): (path: string) => boolean {
  if (prefixes === undefined) return () => false
  const roots = rootsOf('publicPrefixes', prefixes)
  if (roots.includes('')) throw new Error('bearer: publicPrefixes entry "/" would open every path')
  return within(roots)
}

/** What the hook reads of Elysia's context; the test calls the hook with it directly. */
export type GuardContext = {
  readonly request: Request
  readonly set: { status?: unknown; headers: Record<string, string | string[] | number> }
}

/** The guard's `onRequest` and its record of who was admitted, apart from Elysia so a test can call the hook. */
export function createGuard(options: BearerOptions) {
  const guards = guardedBy(options.guardedPrefixes)
  const publicPaths = new Set(options.publicPaths)
  const underPublicPrefix = publicBy(options.publicPrefixes)
  const callers = new WeakMap<Request, string>()
  return {
    callerOf: (request: Request) => callers.get(request),
    onRequest: (context: GuardContext): Response | Promise<Response | undefined> | undefined => {
      const { request } = context
      // The path the router matches on, which the hook's type leaves out. Missing or unreadable, it is guarded.
      const path = 'path' in context ? context.path : undefined
      if (typeof path === 'string' && path.startsWith('/')) {
        if (publicPaths.has(path) || underPublicPrefix(path) || !guards(path)) return undefined
      }
      const header = request.headers.get('authorization') ?? ''
      const token = SCHEME.test(header)
        ? matchToken(options.tokens, header.replace(SCHEME, ''))
        : undefined
      const decide = (answer: unknown): Response | undefined => {
        const { caller, headers } = opened(answer)
        // Only a name admits: a hook typed loosely may hand back `null`, `false` or `''`.
        if (typeof caller !== 'string' || caller === '') {
          context.set.status = 401
          const refusal = problemResponse(
            {
              status: 401,
              type: 'unauthorized',
              title: 'Unauthorized',
              detail: 'A valid bearer token is required.',
            },
            { 'www-authenticate': 'Bearer' },
          )
          if (headers !== undefined) {
            for (const [name, value] of headers) {
              if (name !== 'set-cookie') refusal.headers.set(name, value)
            }
            for (const cookie of headers.getSetCookie())
              refusal.headers.append('set-cookie', cookie)
          }
          return refusal
        }
        if (headers !== undefined) {
          for (const [name, value] of headers) {
            if (name !== 'set-cookie') context.set.headers[name] = value
          }
          const cookies = headers.getSetCookie()
          if (cookies.length > 0) context.set.headers['set-cookie'] = cookies
        }
        callers.set(request, caller)
        options.onCaller?.({ caller, request })
        return undefined
      }
      // A sync answer, a token's included, keeps the hook sync: MIGRATING.md records an async `onRequest` in front of
      // `autoHead()` answering 500 to a route's first request on rc.5.
      if (token !== undefined) return decide(token)
      const answer = options.authenticate?.(request)
      return isThenable(answer) ? answer.then(decide) : decide(answer)
    },
  }
}

export function bearer(options: BearerOptions) {
  const guard = createGuard(options)
  return new Elysia().onRequest(guard.onRequest).derive('global', ({ request }) => ({
    /** the caller's name (a token's, or `authenticate`'s), never the token; absent on a public or unguarded path */
    caller: guard.callerOf(request),
  }))
}
