import { expect, test } from 'bun:test'
import * as fc from 'fast-check'

import { matchToken, MIN_TOKEN_LENGTH, parseTokens } from '../src/tokens.ts'

// Well-formed Unicode only: UTF-8 turns every lone surrogate into U+FFFD, so two such strings share a digest.
// Neither an environment value nor a header can carry one.
const char = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 })
const tokenChar = char.filter((c) => !/[\s,]/.test(c))
const chars = (min: number, max: number) =>
  fc.string({ unit: tokenChar, minLength: min, maxLength: max })
// minLength of `fc.string` counts units, and the rule counts UTF-16 code units, which are never fewer.
const validToken = chars(MIN_TOKEN_LENGTH, MIN_TOKEN_LENGTH * 2)
const shortToken = chars(0, MIN_TOKEN_LENGTH - 1).filter((t) => t.length < MIN_TOKEN_LENGTH)
const validName = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
// The whitespace `/\s/` names, without a comma.
const space = fc.constantFrom(
  ' ',
  '\t',
  '\n',
  '\r',
  '\v',
  '\f',
  '\u00a0',
  '\u2028',
  '\u3000',
  '\ufeff',
)
const padding = fc.string({ unit: space, maxLength: 3 })

type Pair = { name: string; token: string }
const pairs = (minLength: number) =>
  fc.uniqueArray(fc.record({ name: validName, token: validToken }), {
    minLength,
    maxLength: 5,
    comparator: (a: Pair, b: Pair) => a.name === b.name || a.token === b.token,
  })

const entry = ({ name, token }: Pair) => `${name}:${token}`

/** The message `parseTokens` gives for `bad` placed after the valid entries. */
function rejection(valid: readonly Pair[], bad: string): string {
  try {
    parseTokens([...valid.map(entry), bad].join(','), 'API_TOKEN')
  } catch (error) {
    return (error as Error).message
  }
  return 'accepted'
}

const at = (valid: readonly Pair[]) => `API_TOKEN entry ${valid.length + 1}`

test('every parsed token matches its own name, however the entries are padded', () => {
  fc.assert(
    fc.property(pairs(1), padding, padding, (valid, before, after) => {
      const tokens = parseTokens(valid.map((pair) => before + entry(pair) + after).join(','))
      expect(tokens.map(({ name }) => name)).toEqual(valid.map(({ name }) => name))
      for (const { name, token } of valid) expect(matchToken(tokens, token)).toBe(name)
    }),
  )
})

test('no other string matches, near misses included', () => {
  const attempt = pairs(1).chain((valid) => {
    const known = fc.constantFrom(...valid.map(({ token }) => token))
    const near = fc.oneof(
      fc.string({ unit: 'grapheme' }),
      known.chain((token) => fc.nat(token.length - 1).map((end) => token.slice(0, end))),
      fc.tuple(known, char).map(([token, c]) => token + c),
      fc.tuple(known, char).map(([token, c]) => c + token),
      known.map((token) => token.toUpperCase()),
      fc.constantFrom(...valid.map(entry), ...valid.map(({ name }) => name)),
    )
    const tokens = new Set(valid.map(({ token }) => token))
    // A slice may cut a surrogate pair in half.
    const other = near.filter((s) => s.isWellFormed() && !tokens.has(s))
    return fc.tuple(fc.constant(valid), other)
  })
  fc.assert(
    fc.property(attempt, ([valid, presented]) => {
      const tokens = parseTokens(valid.map(entry).join(','))
      expect(matchToken(tokens, presented)).toBeUndefined()
    }),
  )
})

test('a value with no entry is rejected', () => {
  const blank = fc.string({ unit: fc.oneof(space, fc.constant(',')) })
  fc.assert(
    fc.property(blank, (value) => {
      expect(() => parseTokens(value)).toThrow('needs at least one name:token pair')
    }),
  )
})

test('an entry with no colon or an invalid name is rejected', () => {
  const noColon = chars(1, 80).filter((s) => !s.includes(':'))
  const badName = fc
    .string({ unit: char.filter((c) => c !== ':' && c !== ','), maxLength: 80 })
    // The entry is trimmed first, so only the name as trimmed can break the rule.
    .filter((name) => !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name.trimStart()))
  const bad = fc.oneof(
    noColon,
    fc.tuple(badName, validToken).map(([name, token]) => `${name}:${token}`),
  )
  fc.assert(
    fc.property(pairs(0), bad, (valid, value) => {
      expect(rejection(valid, value)).toBe(`${at(valid)} is not a name:token pair`)
    }),
  )
})

test('a token with whitespace in it is rejected, whatever its length', () => {
  // Trailing whitespace is trimmed off the entry, so a character follows the space.
  const spaced = fc
    .tuple(chars(0, 40), space, chars(1, 40))
    .map(([head, ws, tail]) => head + ws + tail)
  fc.assert(
    fc.property(pairs(0), validName, spaced, (valid, name, token) => {
      expect(rejection(valid, entry({ name, token }))).toBe(
        `${at(valid)}: a token holds no whitespace`,
      )
    }),
  )
})

test('a token under the minimum length is rejected', () => {
  fc.assert(
    fc.property(pairs(0), validName, shortToken, (valid, name, token) => {
      expect(rejection(valid, entry({ name, token }))).toBe(
        `${at(valid)}: a token needs at least ${MIN_TOKEN_LENGTH} characters`,
      )
    }),
  )
})

test('a repeated name is rejected', () => {
  const repeated = pairs(1).chain((valid) =>
    fc.tuple(fc.constant(valid), fc.constantFrom(...valid.map(({ name }) => name))),
  )
  fc.assert(
    fc.property(repeated, validToken, ([valid, name], token) => {
      expect(rejection(valid, entry({ name, token }))).toBe(`${at(valid)} repeats a name`)
    }),
  )
})
