import { expect, test } from 'bun:test'
import { createHealth } from '../src/app/health.ts'

test('ok, degraded while a reason stands, draining for good', () => {
  const health = createHealth('abc')
  expect(health.report()).toEqual({ status: 'ok', version: 'abc' })
  health.setReason('database', 'database_unreachable')
  expect(health.report()).toEqual({
    status: 'degraded',
    version: 'abc',
    reasons: ['database_unreachable'],
  })
  health.setReason('database', null)
  expect(health.report().status).toBe('ok')
  health.drain()
  health.setReason('database', 'database_unreachable')
  expect(health.report()).toEqual({ status: 'draining', version: 'abc' })
})
