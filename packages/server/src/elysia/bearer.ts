/**
 * Deny by default: every request needs a named token unless its path is listed as public.
 *
 * The guard runs in `onRequest`, which Elysia 2 runs for every request before routing, parsing and validation. An
 * unknown path answers 401 and a wrong body is never described to a stranger. It refuses with a `Response`: on
 * 2.0.0-rc.5 an `Error` or `HTTPError` returned from `onRequest` answers 500, and in `onTransform` a returned
 * refusal runs the handler. The `derive` below only reads the name the guard found; it decides nothing.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { Elysia } from 'elysia'
import { problemResponse } from './problem.ts'

export type NamedToken = { readonly name: string; readonly digest: Buffer }

export const MIN_TOKEN_LENGTH = 32

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const SCHEME = /^Bearer +/i

// Digests have one length, so the comparison leaks neither a token's bytes nor its length.
const digest = (token: string) => createHash('sha256').update(token).digest()

/**
 * Parses `name:token` pairs separated by commas. A message points at an entry by its position, led by `key` (the
 * variable the value came from) when given, and never quotes an entry: a mistyped entry may be the token itself.
 */
export function parseTokens(value: string, key?: string): NamedToken[] {
  const lead = key === undefined ? '' : `${key} `
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) throw new Error(`${lead}needs at least one name:token pair`)
  const names = new Set<string>()
  return entries.map((entry, index) => {
    const at = `${lead}entry ${index + 1}`
    const colon = entry.indexOf(':')
    const name = entry.slice(0, Math.max(colon, 0))
    const token = entry.slice(colon + 1)
    if (colon < 0 || !NAME.test(name)) throw new Error(`${at} is not a name:token pair`)
    // No header can present a token with whitespace in it: such an entry would never match.
    if (/\s/.test(token)) throw new Error(`${at}: a token holds no whitespace`)
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`${at}: a token needs at least ${MIN_TOKEN_LENGTH} characters`)
    }
    if (names.has(name)) throw new Error(`${at} repeats a name`)
    names.add(name)
    return { name, digest: digest(token) }
  })
}

/** The name of the token that matches. Every entry is compared, whichever one matches. */
export function matchToken(tokens: readonly NamedToken[], presented: string): string | undefined {
  const candidate = digest(presented)
  let matched: string | undefined
  for (const token of tokens) {
    if (timingSafeEqual(token.digest, candidate)) matched = token.name
  }
  return matched
}

export type BearerOptions = {
  readonly tokens: readonly NamedToken[]
  /** Paths that need no token, each compared whole: `/health` is public, `/health/more` is not. */
  readonly publicPaths: readonly string[]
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
      return undefined
    })
    .derive('global', ({ request }) => ({
      /** the name of the caller's token, never the token; absent on a public path */
      caller: callers.get(request),
    }))
}
