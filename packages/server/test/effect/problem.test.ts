import { expect, test } from 'bun:test'
import * as Cause from 'effect/Cause'
import * as Data from 'effect/Data'
import {
  ConnectionError,
  ConstraintError,
  SqlError,
  StatementTimeoutError,
  UnknownError,
} from 'effect/sql/SqlError'
import { createErrorProblem } from '../../src/effect/index.ts'

class Gone extends Data.TaggedError('Gone')<{}> {}

const problem = createErrorProblem<Gone>({
  Gone: { status: 410, type: 'gone', title: 'Gone', detail: 'It is gone.' },
})

const sqlError = (
  reason: ConnectionError | ConstraintError | StatementTimeoutError | UnknownError,
) => new SqlError({ reason })

class Short extends Data.TaggedError('Short')<{ readonly left: number }> {}

test('a function document carries the error’s own field', async () => {
  const short = createErrorProblem<Short | Gone>({
    Gone: { status: 410, type: 'gone', title: 'Gone', detail: 'It is gone.' },
    Short: (error) => ({
      status: 409,
      type: 'short',
      title: 'Conflict',
      detail: 'Not enough stock.',
      left: error.left,
    }),
  })
  const response = short(new Short({ left: 2 }), () => {})
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ type: 'short', left: 2 })
})

test('a refused or lost connection answers 503 database_unavailable and reports nothing', async () => {
  const reported: unknown[] = []
  const refused = sqlError(new ConnectionError({ cause: new Error('ECONNREFUSED') }))
  // A driver wraps the SQL error in its own, with the cause one or two levels down, or inside an Effect `Cause`.
  const wrapped = new Error('query failed', { cause: new Error('driver', { cause: refused }) })
  const inCause = new Error('Failed query', { cause: Cause.fail(refused) })
  const inDefect = new Error('Failed query', { cause: Cause.die(refused) })
  // A session the server ended while a query ran: the driver's code, whatever reason the SQL error gives it.
  const shutdown = sqlError(
    new UnknownError({
      cause: Object.assign(new Error('terminating connection'), { code: '57P01' }),
    }),
  )
  const slow = sqlError(new StatementTimeoutError({ cause: new Error('statement timeout') }))
  for (const error of [refused, wrapped, inCause, inDefect, shutdown, slow]) {
    const response = problem(error, (each) => reported.push(each))
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(await response.json()).toEqual({
      type: 'database_unavailable',
      title: 'Service Unavailable',
      status: 503,
      detail: 'The database cannot be reached now. Try again shortly.',
    })
  }
  expect(reported).toEqual([])
})

test('any other database error stays a 500 that is reported, with nothing of it in the body', async () => {
  const reported: unknown[] = []
  const violated = sqlError(new ConstraintError({ cause: new Error('duplicate key') }))
  const response = problem(violated, (each) => reported.push(each))
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('duplicate')
  expect(reported).toEqual([violated])
})

test('an error chain too deep to be a database error is a 500', () => {
  let error: unknown = sqlError(new ConnectionError({ cause: new Error('refused') }))
  for (let level = 0; level < 6; level++) error = new Error('wrapper', { cause: error })
  expect(problem(error, () => {}).status).toBe(500)
})

test('a database error with another code, and a cause that is no error, are 500s', () => {
  const syntax = sqlError(
    new UnknownError({ cause: Object.assign(new Error('syntax'), { code: '42601' }) }),
  )
  expect(problem(syntax, () => {}).status).toBe(500)
  expect(problem(new Error('x', { cause: Cause.interrupt() }), () => {}).status).toBe(500)
})

test('a socket error code outside a SQL error is no database outage: it is a 500 that is reported', () => {
  const reported: unknown[] = []
  const upstream = new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
  })
  expect(problem(upstream, (each) => reported.push(each)).status).toBe(500)
  expect(reported).toEqual([upstream])
  const code = Object.assign(new Error('terminating connection'), { code: '57P01' })
  expect(problem(code, () => {}).status).toBe(500)
})
