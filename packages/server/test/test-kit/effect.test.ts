import { expect, test } from 'bun:test'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { Transactions } from '../../src/effect/transactions.ts'
import { memoryTransactions, onCommit, testRuntime } from '../../src/test-kit/effect.ts'

test('a nested run that fails and is caught leaves none of its writes, one that succeeds commits with the outer', async () => {
  const written: string[] = []
  const write = (value: string) => onCommit(() => written.push(value))
  const { run } = await testRuntime(memoryTransactions, { start: 0 })
  await run(
    Transactions.use((transactions) =>
      transactions.run(
        Effect.gen(function* () {
          yield* write('outer')
          yield* Effect.ignore(
            transactions.run(Effect.andThen(write('failed'), Effect.fail('refused'))),
          )
          yield* transactions.run(write('inner'))
          expect(written).toEqual([])
        }),
      ),
    ),
  )
  expect(written).toEqual(['outer', 'inner'])
})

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
