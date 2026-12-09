import { expect, test } from 'bun:test'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { testRuntime } from '../../src/test-kit/effect.ts'

test('a layer that forks a repeating sleep builds at the start time, not after 56 years of ticks', async () => {
  const ticks: number[] = []
  const sweeper = Layer.effectDiscard(
    Effect.forkScoped(
      Effect.repeat(
        Effect.map(Clock.currentTimeMillis, (now) => ticks.push(now)),
        Schedule.spaced('1 second'),
      ),
    ),
  )
  const start = '2026-03-01T10:00:00.000Z'
  const { run, advance } = await testRuntime(sweeper, { start })
  expect(await run(Clock.currentTimeMillis)).toBe(new Date(start).getTime())
  await advance(3000)
  // The first run at the start, then one a second.
  expect(ticks.map((tick) => tick - new Date(start).getTime())).toEqual([0, 1000, 2000, 3000])
})
