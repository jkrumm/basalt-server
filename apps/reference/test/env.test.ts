import { matchToken, MIN_TOKEN_LENGTH, namedToken } from 'basalt-server/tokens'
import { expect, test } from 'bun:test'
import { parseEnv } from '../src/core/env.ts'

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
    databasePoolMax: 2,
    jobsPoolMax: 2,
  })
})

test('a URL without a host, port or user takes them from PGHOST, PGPORT and PGUSER, as libpq does', () => {
  const socket = { ...required, DATABASE_URL: 'postgres:///app', PGHOST: '/tmp', PGUSER: 'app' }
  expect(parseEnv(socket).databaseUrl).toBe('postgres:///app?host=%2Ftmp&user=app')
  expect(
    parseEnv({ ...required, PGHOST: '/tmp', PGPORT: '6543', PGUSER: 'other' }).databaseUrl,
  ).toBe(required.DATABASE_URL)
  expect(parseEnv({ ...socket, DATABASE_URL: 'postgres:///app?host=/run' }).databaseUrl).toBe(
    'postgres:///app?host=%2Frun&user=app',
  )
  expect(() => parseEnv({ ...socket, PGPORT: 'x' })).toThrow(/^PGPORT: /)
})

test('the session secret is 32 characters without whitespace, or nothing', () => {
  expect(parseEnv(required).sessionSecret).toBeUndefined()
  expect(parseEnv({ ...required, SESSION_SECRET: 's'.repeat(32) }).sessionSecret).toBe(
    's'.repeat(32),
  )
  for (const secret of ['short', `${'s'.repeat(32)} x`]) {
    expect(() => parseEnv({ ...required, SESSION_SECRET: secret })).toThrow(
      /^SESSION_SECRET: (?!.*short)/,
    )
  }
})

test('retention is off unless a whole number of days is set', () => {
  expect(parseEnv(required).noteRetentionDays).toBeUndefined()
  expect(parseEnv({ ...required, NOTE_RETENTION_DAYS: '30' }).noteRetentionDays).toBe(30)
  for (const days of ['0', '1.5', 'week']) {
    expect(() => parseEnv({ ...required, NOTE_RETENTION_DAYS: days })).toThrow(
      /^NOTE_RETENTION_DAYS: /,
    )
  }
})

test('the gateway is a URL with its token, or nothing', () => {
  expect(parseEnv(required).gateway).toBeUndefined()
  expect(parseEnv({ ...required, EMAIL_GATEWAY_TOKEN: 'unused' }).gateway).toBeUndefined()
  const gateway = { url: 'https://gateway.example.com', token: 'secret' }
  const set = { ...required, EMAIL_GATEWAY_URL: gateway.url, EMAIL_GATEWAY_TOKEN: gateway.token }
  expect(parseEnv(set).gateway).toEqual(gateway)
  expect(() => parseEnv({ ...required, EMAIL_GATEWAY_URL: gateway.url })).toThrow(
    /^EMAIL_GATEWAY_TOKEN: required when EMAIL_GATEWAY_URL is set$/,
  )
  expect(() =>
    parseEnv({ ...required, API_TOKENS: 'ci:x', EMAIL_GATEWAY_URL: gateway.url }),
  ).toThrow(/^API_TOKENS: .*; EMAIL_GATEWAY_TOKEN: required when/)
  expect(() => parseEnv({ ...set, EMAIL_GATEWAY_URL: 'ftp://secret' })).toThrow(
    /^EMAIL_GATEWAY_URL: (?!.*secret)/,
  )
  expect(() => parseEnv({ ...set, EMAIL_GATEWAY_TOKEN: 'two words' })).toThrow(
    /^EMAIL_GATEWAY_TOKEN: must not contain whitespace$/,
  )
})

test('reads what is set', () => {
  const env = parseEnv({
    ...required,
    PORT: '8080',
    HOST: '0.0.0.0',
    APP_ENV: 'prod',
    GIT_SHA: 'abc1234',
    DATABASE_POOL_MAX: '4',
    JOBS_POOL_MAX: '3',
  })
  expect(env).toMatchObject({ databasePoolMax: 4, jobsPoolMax: 3 })
  expect(env).toMatchObject({ port: 8080, host: '0.0.0.0', appEnv: 'prod', version: 'abc1234' })
  expect(env.tokens.map((token) => token.name)).toEqual(['ci'])
})

test('reads the telemetry variables, none of them set by default', () => {
  expect(parseEnv(required)).toMatchObject({
    hostLabel: '',
    otlpEndpoint: undefined,
    otlpHeaders: {},
  })
  const env = parseEnv({
    ...required,
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com',
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20a=b, x-team = example,',
  })
  expect(env.otlpHeaders).toEqual({ authorization: 'Bearer a=b', 'x-team': 'example' })
})

test('refuses a header value that is not percent-encoded, without quoting it', () => {
  const failure = parseEnv.bind(null, { ...required, OTEL_EXPORTER_OTLP_HEADERS: 'x=secret%' })
  expect(failure).toThrow(/^OTEL_EXPORTER_OTLP_HEADERS: entry 1: the value is not percent-encoded$/)
})

test.each(['x-team=example,secret', '=secret'])('refuses the header list %s', (list) => {
  const failure = parseEnv.bind(null, { ...required, OTEL_EXPORTER_OTLP_HEADERS: list })
  expect(failure).toThrow(/^OTEL_EXPORTER_OTLP_HEADERS: entry [12]: expected name=value$/)
})

test('names every wrong variable on one line, without its value', () => {
  const wrong = { APP_ENV: 'staging', DATABASE_URL: 'mysql://secret', API_TOKENS: 'ci:short' }
  const failure = parseEnv.bind(null, wrong)
  expect(failure).toThrow(/^APP_ENV: .*; DATABASE_URL: .*; API_TOKENS: entry 1: .*$/)
  expect(failure).not.toThrow(/secret|short|staging/)
})

test('the summary service is a URL with its token, or nothing', () => {
  expect(parseEnv(required).summary).toBeUndefined()
  expect(parseEnv({ ...required, SUMMARY_TOKEN: 'unused' }).summary).toBeUndefined()
  const summary = { url: 'https://summary.example.com/api', token: 'secret' }
  const set = { ...required, SUMMARY_URL: summary.url, SUMMARY_TOKEN: summary.token }
  expect(parseEnv(set).summary).toEqual(summary)
  expect(() => parseEnv({ ...required, SUMMARY_URL: summary.url })).toThrow(
    /^SUMMARY_TOKEN: required when SUMMARY_URL is set$/,
  )
  expect(() => parseEnv({ ...set, SUMMARY_URL: 'ftp://summary.example.com' })).toThrow(
    /^SUMMARY_URL: /,
  )
})

test('a token of the minimum length is accepted, and only that token matches its name', () => {
  const token = 'c'.repeat(MIN_TOKEN_LENGTH)
  const { tokens } = parseEnv({ ...required, API_TOKENS: `ci:${token},ops:${'d'.repeat(40)}` })
  expect([matchToken(tokens, token), matchToken(tokens, 'd'.repeat(40))]).toEqual(['ci', 'ops'])
  expect(matchToken(tokens, token.slice(1))).toBeUndefined()
  expect(() => parseEnv({ ...required, API_TOKENS: `ci:${token.slice(1)}` })).toThrow(/^API_TOKENS/)
})

test('namedToken names a token of any length, and matchToken finds only that token', () => {
  const shared = namedToken('shared', 'short')
  expect([
    matchToken([shared], 'short'),
    matchToken([shared], 'shor'),
    matchToken([shared], 'shortx'),
  ]).toEqual(['shared', undefined, undefined])
})
