import { expect, test } from 'bun:test'

import { until } from '../../src/test-kit/index.ts'

const never = () => new Promise<boolean>(() => {})

const broken = (): boolean => {
  throw new Error('broken check')
}

test('returns the first truthy value of a sync or an async check', async () => {
  let calls = 0
  expect(await until(() => (++calls === 3 ? 'third' : ''), 'the third call')).toBe('third')
  expect(await until(async () => calls, 'a count')).toBe(3)
})

test('a check that stays falsy fails with a message that names the label', async () => {
  expect(await until(() => false, 'the listener', 30).catch(String)).toBe(
    'Error: timed out after 30 ms waiting for the listener',
  )
})

test('a check that never settles fails the same way', async () => {
  expect(await until(never, 'the answer', 30).catch(String)).toContain('waiting for the answer')
})

test('what the check throws is thrown on', async () => {
  expect(await until(broken, 'anything').catch(String)).toBe('Error: broken check')
})
