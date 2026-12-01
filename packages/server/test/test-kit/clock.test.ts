import { expect, test } from 'bun:test'

import { manualClock } from '../../src/test-kit/index.ts'

test('starts where told and moves only on advance', () => {
  const clock = manualClock('2026-01-01T00:00:00.000Z')
  const first = clock.now()
  expect(first).toEqual(new Date('2026-01-01T00:00:00.000Z'))
  expect(clock.now()).toEqual(first)
  clock.advance(1500)
  expect(clock.now()).toEqual(new Date('2026-01-01T00:00:01.500Z'))
  expect(first).toEqual(new Date('2026-01-01T00:00:00.000Z'))
})

test('takes a date and keeps its own copy', () => {
  const start = new Date('2026-01-01T00:00:00.000Z')
  const clock = manualClock(start)
  start.setUTCFullYear(2000)
  clock.now().setUTCFullYear(2000)
  expect(clock.now().getUTCFullYear()).toBe(2026)
})
