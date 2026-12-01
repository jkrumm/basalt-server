import { expect, test } from 'bun:test'

import { createHealth, errorLine } from '../../src/lifecycle/index.ts'

/** `response()` returns the Response itself, no promise: nothing is awaited before the answer exists. */
async function answer(health: ReturnType<typeof createHealth>) {
  const response = health.response()
  expect(response).toBeInstanceOf(Response)
  return [response.status, await response.json()]
}

test('200 ok with the version', async () => {
  expect(await answer(createHealth('abc'))).toEqual([
    200,
    { status: 'ok', version: 'abc', reasons: [] },
  ])
})

test.each([undefined, ''])('a version of %p reads unknown', (version) => {
  expect(createHealth(version).report().version).toBe('unknown')
})

test('200 degraded while a reason stands', async () => {
  const health = createHealth('abc')
  health.setReason('database', 'database_unreachable')
  health.setReason('upstream', 'upstream_slow')
  expect(await answer(health)).toEqual([
    200,
    { status: 'degraded', version: 'abc', reasons: ['database_unreachable', 'upstream_slow'] },
  ])
  health.setReason('database', null)
  health.setReason('upstream', null)
  expect(health.report().status).toBe('ok')
})

test('503 draining for good', async () => {
  const health = createHealth('abc')
  health.drain()
  health.setReason('database', 'database_unreachable')
  expect(await answer(health)).toEqual([
    503,
    { status: 'draining', version: 'abc', reasons: ['database_unreachable'] },
  ])
})

test('an error is one line, and a query error shows its cause, not its parameters', () => {
  const cause = new Error('connection\nrefused')
  expect(errorLine(new Error('Failed query: insert\nparams: private text', { cause }))).toBe(
    'connection refused',
  )
  expect(errorLine('plain\ntext')).toBe('plain text')
  expect(errorLine(new TypeError(''))).toBe('TypeError')
  expect(errorLine(Object.create(null))).toBe('an error that cannot be printed')
})
