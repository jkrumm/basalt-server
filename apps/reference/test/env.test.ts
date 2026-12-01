import { expect, test } from 'bun:test'
import { parseEnv } from '../src/env.ts'

const required = {
  DATABASE_URL: 'postgres://app@127.0.0.1:5432/app',
  API_TOKENS: `ci:${'a'.repeat(32)}`,
}

test('defaults to loopback, dev and an unknown version', () => {
  expect(parseEnv({ ...required, PORT: '' })).toMatchObject({
    port: 3000,
    host: '127.0.0.1',
    appEnv: 'dev',
    version: 'unknown',
  })
})

test('reads what is set', () => {
  const env = parseEnv({
    ...required,
    PORT: '8080',
    HOST: '0.0.0.0',
    APP_ENV: 'prod',
    GIT_SHA: 'abc1234',
  })
  expect(env).toMatchObject({ port: 8080, host: '0.0.0.0', appEnv: 'prod', version: 'abc1234' })
  expect(env.tokens.map((token) => token.name)).toEqual(['ci'])
})

test('names every wrong variable on one line, without its value', () => {
  const wrong = { APP_ENV: 'staging', DATABASE_URL: 'mysql://secret', API_TOKENS: 'ci:short' }
  const failure = parseEnv.bind(null, wrong)
  expect(failure).toThrow(/^APP_ENV: .*; DATABASE_URL: .*; API_TOKENS: entry 1: .*$/)
  expect(failure).not.toThrow(/secret|short|staging/)
})
