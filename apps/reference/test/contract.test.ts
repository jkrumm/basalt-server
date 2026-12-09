/** The contract check on the app's own routes: the committed document is what they say, and the check refuses what it should. */
import { checkContract } from 'basalt-server/elysia'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OPENAPI_INFO } from '../src/http/openapi.ts'
import { specApp } from '../src/http/spec.ts'

const COMMITTED = fileURLToPath(new URL('../openapi.json', import.meta.url))

test('openapi.json is what the routes say (make spec rewrites it)', async () => {
  expect(await checkContract({ app: specApp(() => {}), ...OPENAPI_INFO, file: COMMITTED })).toEqual(
    [],
  )
})

test('a route with no 2xx schema, and an error answer that is no problem document, are findings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-contract-'))
  try {
    const app = specApp(() => {}).get('/bare', () => 'x')
    const findings = await checkContract({
      app,
      ...OPENAPI_INFO,
      file: join(dir, 'openapi.json'),
      write: true,
    })
    expect(findings.join('\n')).toMatch(/GET \/bare/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
