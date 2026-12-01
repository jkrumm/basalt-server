import { expect, test } from 'bun:test'
import { matchToken, parseTokens } from '../src/app/tokens.ts'

const first = 'a'.repeat(32)
const second = `b:${'b'.repeat(32)}`

test('each entry is a name and the rest, colons included', () => {
  const tokens = parseTokens(` ci:${first} , cron:${second},`)
  expect(tokens.map((token) => token.name)).toEqual(['ci', 'cron'])
  expect(matchToken(tokens, first)).toBe('ci')
  expect(matchToken(tokens, second)).toBe('cron')
  expect(matchToken(tokens, `${first}x`)).toBeUndefined()
  expect(matchToken(tokens, '')).toBeUndefined()
})

test.each([
  ['', 'at least one'],
  ['c'.repeat(40), 'entry 1 is not a name:token pair'],
  [`:${first}`, 'entry 1 is not a name:token pair'],
  [`ci:${'c'.repeat(31)}`, 'entry 1: a token needs at least 32 characters'],
  [`ci:${first},ci:${second}`, 'entry 2 repeats a name'],
  [`ci: ${first}`, 'entry 1: a token holds no whitespace'],
])('refuses %p', (value, message) => {
  expect(() => parseTokens(value)).toThrow(message)
})

test('a refusal never quotes the entry', () => {
  const secret = 'c'.repeat(31)
  expect(() => parseTokens(`ci:${secret}`)).not.toThrow(secret)
})
