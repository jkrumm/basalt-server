/**
 * Named bearer tokens. Source: argo, `apps/api/src/lib/auth-guard.ts` (SHA-256 digests compared with
 * `timingSafeEqual`), extended here from one secret to a list of names. Moves into `basalt-server`
 * with `../http/bearer.ts`.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

export type NamedToken = { readonly name: string; readonly digest: Buffer }

export const MIN_TOKEN_LENGTH = 32

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i

// Digests have one length, so the comparison leaks neither a token's bytes nor its length.
const digest = (token: string) => createHash('sha256').update(token).digest()

/**
 * Parses `name:token` pairs separated by commas. A message points at an entry by its position and never
 * quotes it: a mistyped entry may be the token itself.
 */
export function parseTokens(value: string): NamedToken[] {
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) throw new Error('needs at least one name:token pair')
  const names = new Set<string>()
  return entries.map((entry, index) => {
    const at = `entry ${index + 1}`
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
