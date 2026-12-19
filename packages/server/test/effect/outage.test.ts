import { expect, test } from 'bun:test'
import * as Cause from 'effect/Cause'
import {
  AuthenticationError,
  AuthorizationError,
  ConnectionError,
  ConstraintError,
  DeadlockError,
  LockTimeoutError,
  SerializationError,
  SqlError,
  SqlSyntaxError,
  StatementTimeoutError,
  UnknownError,
} from 'effect/sql/SqlError'
import { fileURLToPath } from 'node:url'
import { isDatabaseUnavailable } from '../../src/effect/db.ts'

/** A driver's error with `code`, as the SQL error that holds it. */
const coded = (code: string) =>
  new SqlError({
    reason: new UnknownError({ cause: Object.assign(new Error('driver'), { code }) }),
  })

/** What Drizzle's Effect driver raises: a query error whose cause is a `Cause` that holds the SQL error. */
const drizzle = (error: unknown) => new Error('Failed query', { cause: Cause.fail(error) })

test.each([
  '57P01',
  '57P02',
  '57P03',
  '57014',
  '08000',
  '08006',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
])('%s inside a SQL error is an outage, outside one it is not', (code) => {
  expect(isDatabaseUnavailable(coded(code))).toBe(true)
  expect(isDatabaseUnavailable(drizzle(coded(code)))).toBe(true)
  expect(isDatabaseUnavailable(Object.assign(new Error('upstream'), { code }))).toBe(false)
})

test.each([ConnectionError, StatementTimeoutError])('%p is an outage', (Reason) => {
  const error = new SqlError({ reason: new Reason({ cause: new Error('driver') }) })
  expect(isDatabaseUnavailable(error)).toBe(true)
  expect(isDatabaseUnavailable(drizzle(error))).toBe(true)
  expect(isDatabaseUnavailable(error.reason)).toBe(true)
})

test.each([
  AuthenticationError,
  AuthorizationError,
  SqlSyntaxError,
  ConstraintError,
  DeadlockError,
  SerializationError,
  LockTimeoutError,
  UnknownError,
])('%p is no outage', (Reason) => {
  const error = new SqlError({ reason: new Reason({ cause: new Error('driver') }) })
  expect(isDatabaseUnavailable(drizzle(error))).toBe(false)
})

test.each(['23505', '42P01', '55P03', '53300'])('%s is no outage', (code) => {
  expect(isDatabaseUnavailable(coded(code))).toBe(false)
})

test('what is no error is no outage', () => {
  for (const value of [undefined, null, 'ECONNRESET', new TypeError('x is undefined')]) {
    expect(isDatabaseUnavailable(value)).toBe(false)
  }
})

/**
 * The packages an entry's module graph loads, dependencies of dependencies too, but for Effect's: it has no route to
 * Elysia, and bundled it left this test's worker about 150 MiB larger for the rest of the run.
 */
async function graphOf(entry: string): Promise<readonly string[]> {
  const built = await Bun.build({
    entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
    target: 'bun',
    metafile: true,
    external: ['effect', 'effect/*', '@effect/*'],
  })
  return Object.keys(built.metafile?.inputs ?? {})
}

const ELYSIA = /node_modules\/(@elysia(js)?\/|elysia\/)/

test('the module graph of basalt-server/effect/db has no elysia', async () => {
  const database = await graphOf('../../src/effect/db.ts')
  expect(database.some((path) => path.endsWith('effect/outage.ts'))).toBe(true)
  expect(database.filter((path) => ELYSIA.test(path))).toEqual([])
  // The check sees Elysia where it is: the effect entry holds the edge's error mapping.
  const edge = await graphOf('../../src/effect/index.ts')
  expect(edge.some((path) => ELYSIA.test(path))).toBe(true)
})
