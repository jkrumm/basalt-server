/**
 * Named bearer tokens, free of Elysia: `basalt-server/tokens` is what a server on an older Elysia imports, so it
 * names no `elysia` module. `basalt-server/elysia` re-exports these and keeps its own exports unchanged.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

export type NamedToken = { readonly name: string; readonly digest: Buffer }

export const MIN_TOKEN_LENGTH = 32

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i

// Digests have one length, so the comparison leaks neither a token's bytes nor its length.
const digest = (token: string) => createHash('sha256').update(token).digest()

/**
 * The named token of a name and its value, with the digest `matchToken` compares. No rule applies here: a caller that
 * holds one secret need not fit `parseTokens`' name and length rules. `parseTokens` builds its entries with it.
 */
export function namedToken(name: string, token: string): NamedToken {
  return { name, digest: digest(token) }
}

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
    return namedToken(name, token)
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
