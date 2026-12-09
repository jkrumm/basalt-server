/** The nightly retention on fakes, under a TestClock: an Effect program whose time a test moves. */
import { expect, test } from 'bun:test'
import * as Cron from 'effect/Cron'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import type { Note } from '../src/core/notes.ts'
import { memoryNotes } from '../src/services/fakes.ts'
import { NoteStore } from '../src/services/notes.ts'
import { RETENTION_CRON, retentionLayer, sweep } from '../src/services/retention.ts'
import { keptLines, START } from './support/services.ts'

const DAY_MS = 86_400_000

const noteAt = (now: number, days: number): Note => ({
  id: crypto.randomUUID(),
  body: `${days} days old`,
  createdAt: new Date(now - days * DAY_MS),
})

/** Runs `program` on fake notes, a logger that keeps its lines and a TestClock set to `START`. */
function onTestClock<A>(
  program: Effect.Effect<A, never, NoteStore | Scope.Scope>,
  notes = memoryNotes,
) {
  const logged = keptLines()
  const layer = Layer.mergeAll(notes, logged.layer, TestClock.layer())
  const run = Effect.andThen(TestClock.setTime(Date.parse(START)), program)
  return {
    lines: logged.lines,
    result: Effect.runPromise(Effect.provide(Effect.scoped(run), layer)),
  }
}

test('a run deletes the notes older than the retention and keeps the rest', async () => {
  const { lines, result } = onTestClock(
    Effect.gen(function* () {
      const store = yield* NoteStore
      const now = (yield* DateTime.nowAsDate).getTime()
      for (const days of [31, 30, 1]) yield* store.insert(noteAt(now, days))
      yield* sweep(30)
      return (yield* store.list(10)).map((note) => note.body)
    }),
  )
  expect(await result).toEqual(['1 days old', '30 days old'])
  expect(lines).toEqual(['retention: deleted 1 notes older than 30 days'])
})

test('the schedule is 03:00 in its time zone, in winter and in summer', () => {
  const next = (after: string) => Cron.next(RETENTION_CRON, new Date(after)).toISOString()
  expect(next('2026-01-10T12:00:00Z')).toBe('2026-01-11T02:00:00.000Z')
  expect(next('2026-07-10T12:00:00Z')).toBe('2026-07-11T01:00:00.000Z')
})

test('the layer runs at 03:00 Europe/Berlin and not before, on the TestClock', async () => {
  const { lines, result } = onTestClock(
    Effect.gen(function* () {
      const store = yield* NoteStore
      const now = (yield* DateTime.nowAsDate).getTime()
      yield* store.insert(noteAt(now, 40))
      const scope = yield* Scope.make()
      yield* Layer.buildWithScope(retentionLayer(30), scope)
      // From 2026-03-01T10:00Z the next run is 2026-03-02T02:00Z: one millisecond short of it, nothing ran.
      yield* TestClock.adjust(16 * 60 * 60 * 1000 - 1)
      const before = (yield* store.list(10)).length
      yield* TestClock.adjust(1)
      const after = (yield* store.list(10)).length
      yield* Scope.close(scope, Exit.void)
      return { before, after }
    }),
  )
  expect(await result).toEqual({ before: 1, after: 0 })
  expect(lines).toEqual([
    'retention: scheduled, next run 2026-03-02T02:00:00.000Z',
    'retention: deleted 1 notes older than 30 days',
  ])
})

test('a failed run is reported and the next one still runs', async () => {
  let calls = 0
  const failing = Layer.succeed(
    NoteStore,
    NoteStore.of({
      insert: () => Effect.void,
      find: () => Effect.succeed(undefined),
      list: () => Effect.succeed([]),
      deleteCreatedBefore: () =>
        Effect.suspend(() =>
          ++calls === 1 ? Effect.die(new Error('database gone')) : Effect.succeed(0),
        ),
    }),
  )
  const { lines, result } = onTestClock(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Layer.buildWithScope(retentionLayer(30), scope)
      yield* TestClock.adjust(16 * 60 * 60 * 1000)
      yield* TestClock.adjust(DAY_MS)
      yield* Scope.close(scope, Exit.void)
    }),
    failing,
  )
  await result
  expect(calls).toBe(2)
  expect(lines.slice(1)).toEqual([
    'failed: database gone',
    'retention: deleted 0 notes older than 30 days',
  ])
})

test('without a retention nothing is scheduled', async () => {
  const { lines, result } = onTestClock(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Layer.buildWithScope(retentionLayer(undefined), scope)
      yield* Scope.close(scope, Exit.void)
    }),
  )
  await result
  expect(lines).toEqual(['retention is off: NOTE_RETENTION_DAYS is unset, notes are kept'])
})
