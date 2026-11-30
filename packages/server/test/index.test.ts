import { expect, test } from 'bun:test'

import { packageName } from '../src/index.ts'

test('the package names itself', () => {
  expect<string>(packageName).toBe('basalt-server')
})
