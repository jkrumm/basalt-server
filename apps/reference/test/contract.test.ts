/** The contract check on the app's own routes: the committed document is what they say. */
import { checkContract } from 'basalt-server/elysia'
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { OPENAPI_INFO } from '../src/http/openapi.ts'
import { specApp } from '../src/http/spec.ts'

const COMMITTED = fileURLToPath(new URL('../openapi.json', import.meta.url))

test('openapi.json is what the routes say (make spec rewrites it)', async () => {
  expect(await checkContract({ app: specApp(() => {}), ...OPENAPI_INFO, file: COMMITTED })).toEqual(
    [],
  )
})
