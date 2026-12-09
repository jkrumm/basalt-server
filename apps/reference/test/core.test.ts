/** The plain-TypeScript core against a clock the test moves: no Effect, no TestClock, nothing to start. */
import { manualClock } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import { retentionCutoff } from '../src/core/notes.ts'
import { BACKOFF_MS, failureOf, type OutboxRow } from '../src/core/outbox.ts'

const START = '2026-03-01T10:00:00.000Z'

const pending = (attempts: number, due: Date): OutboxRow => ({
  id: '00000000-0000-4000-8000-000000000001',
  path: '/send',
  body: {},
  status: 'pending',
  attempts,
  nextAttemptAt: due,
  deliveredAt: null,
})

test('each failure plans the next attempt one step further up the ladder, and the ninth ends it', () => {
  const clock = manualClock(START)
  let row = pending(0, clock.now())
  const waits: number[] = []
  for (let attempt = 1; attempt <= BACKOFF_MS.length; attempt++) {
    const failure = failureOf(row, clock.now())
    expect(failure).toMatchObject({ attempts: attempt, status: 'pending' })
    waits.push(failure.nextAttemptAt.getTime() - clock.now().getTime())
    // The next attempt runs when it is due.
    clock.advance(waits.at(-1) ?? 0)
    row = pending(failure.attempts, failure.nextAttemptAt)
    expect(row.nextAttemptAt).toEqual(clock.now())
  }
  expect(waits).toEqual([...BACKOFF_MS])
  expect(failureOf(row, clock.now())).toEqual({
    attempts: BACKOFF_MS.length + 1,
    status: 'failed',
    nextAttemptAt: row.nextAttemptAt,
  })
})

test('a note is past its retention once the clock is beyond the days', () => {
  const clock = manualClock(START)
  const created = clock.now()
  clock.advance(30 * 24 * 60 * 60 * 1000 - 1)
  expect(created >= retentionCutoff(clock.now(), 30)).toBe(true)
  clock.advance(2)
  expect(created < retentionCutoff(clock.now(), 30)).toBe(true)
})
