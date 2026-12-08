/**
 * What the drain order would be with one Scope finalizer per step, which is the plain Effect shape: the
 * reference app's registrations as `src/index.ts` makes them, and its resources in acquisition order.
 */
import { Effect, Exit, Scope } from 'effect'
import { expect, test } from 'bun:test'

async function closed(names: readonly string[]) {
  const ran: string[] = []
  const scope = Scope.makeUnsafe('sequential')
  for (const name of names) {
    await Effect.runPromise(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => ran.push(name)),
      ),
    )
  }
  await Effect.runPromise(Scope.close(scope, Exit.void))
  return ran
}

test('registrations written in drain order come out backwards', async () => {
  const registered = ['telemetry', 'event streams', 'listener', 'retention', 'jobs', 'database']
  expect(await closed(registered)).toEqual([
    'database',
    'jobs',
    'retention',
    'listener',
    'event streams',
    'telemetry',
  ])
})

test('resources registered as acquired stop the listener before the streams close', async () => {
  const acquired = ['telemetry', 'database', 'jobs', 'event streams', 'retention', 'listener']
  expect(await closed(acquired)).toEqual([
    'listener',
    'retention',
    'event streams',
    'jobs',
    'database',
    'telemetry',
  ])
})

test('a finalizer added to a closing scope runs at once, beside the step still running', async () => {
  const ran: string[] = []
  const held = Promise.withResolvers<void>()
  const scope = Scope.makeUnsafe('sequential')
  await Effect.runPromise(
    Scope.addFinalizer(
      scope,
      Effect.promise(() => held.promise).pipe(Effect.andThen(Effect.sync(() => ran.push('first')))),
    ),
  )
  const closing = Effect.runPromise(Scope.close(scope, Exit.void))
  await Effect.runPromise(
    Scope.addFinalizer(
      scope,
      Effect.sync(() => ran.push('late')),
    ),
  )
  held.resolve()
  await closing
  expect(ran).toEqual(['late', 'first'])
})
