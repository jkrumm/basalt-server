import { expect, test } from 'bun:test'
import { parseEnv } from '../src/env.ts'

type Config = { readonly port: string; readonly token: string }

/** A hand-written Standard Schema: the package depends on no validator. */
const schema = {
  '~standard': {
    validate: (
      input: unknown,
    ):
      | { value: Config }
      | { issues: { path: (string | { key: string })[]; message: string }[] } => {
      const { PORT = '3000', API_TOKEN = '' } = input as Record<string, string | undefined>
      const issues = [
        ...(/^\d+$/.test(PORT) ? [] : [{ path: ['PORT'], message: 'expected a number' }]),
        ...(API_TOKEN.length >= 32
          ? []
          : [{ path: [{ key: 'API_TOKEN' }], message: 'expected 32 characters' }]),
      ]
      return issues.length > 0 ? { issues } : { value: { port: PORT, token: API_TOKEN } }
    },
  },
}

const token = 'a'.repeat(32)

test('returns the value of the schema', () => {
  expect(parseEnv(schema, { PORT: '8080', API_TOKEN: token })).toEqual({ port: '8080', token })
})

test('names every wrong variable on one line and quotes no value', () => {
  const looksLikeAToken = 'sk-live-0123456789'
  const failure = () => parseEnv(schema, { PORT: 'x', API_TOKEN: looksLikeAToken })
  expect(failure).toThrow(/^PORT: expected a number; API_TOKEN: expected 32 characters$/)
  expect(failure).not.toThrow(looksLikeAToken)
})

test('an empty variable counts as unset, so the default of the schema applies', () => {
  expect(parseEnv(schema, { PORT: '', API_TOKEN: token }).port).toBe('3000')
})

test('an issue without a path is its message alone', () => {
  const whole = { '~standard': { validate: () => ({ issues: [{ message: 'expected a set' }] }) } }
  expect(() => parseEnv(whole, {})).toThrow(/^expected a set$/)
})

test('refuses an async schema, also one that rejects', () => {
  const later = { '~standard': { validate: () => Promise.reject(new Error('secret')) } }
  expect(() => parseEnv(later, {})).toThrow(/^parseEnv takes a synchronous schema$/)
})
