import { expect, test } from 'bun:test'

const failing = (): Promise<number> => Promise.reject(new Error('gone'))

test('discarded', () => {
  expect(failing()).rejects.toThrow('gone')
  expect(failing()).resolves.toBe(1)
  expect(failing()).rejects.not.toThrow('gone')
  expect(failing()).not.resolves.toBe(1)
  void expect(failing()).rejects.toThrow('gone')
})

test('awaited, returned or kept', async () => {
  await expect(failing()).rejects.toThrow('gone')
  const assertion = expect(failing()).rejects.toThrow('gone')
  await Promise.all([assertion, expect(failing()).rejects.toThrow('gone')])
  expect(1).toBe(1)
})

// What bun's types make of an awaited matcher, in a file under test/ that is not named *.test.ts.
const matcher = (): void => {}

test('an await on a void matcher', async () => {
  await matcher()
})

test('returned', () => expect(failing()).rejects.toThrow('gone'))
