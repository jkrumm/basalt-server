import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openApiDocument } from '../packages/server/src/elysia/index.ts'
import { OPENAPI_INFO } from '../apps/reference/src/http/openapi.ts'
import { checkSpec, run, SPEC_FILE, specApp } from './openapi.ts'

const directory = await mkdtemp(join(tmpdir(), 'openapi-'))
afterAll(() => rm(directory, { recursive: true, force: true }))

type Responses = Record<string, { content?: Record<string, unknown> }>
type Document = { paths: Record<string, Record<string, { responses: Responses }>> }

const document = async (): Promise<Document> =>
  JSON.parse(JSON.stringify(await openApiDocument(specApp(), OPENAPI_INFO)))

const operations = async () =>
  Object.entries((await document()).paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, { responses }]) => ({
      route: `${method.toUpperCase()} ${path}`,
      responses,
    })),
  )

test('the committed file is what the routes say, and two builds are the same bytes', async () => {
  expect(await checkSpec({ file: SPEC_FILE, write: false })).toEqual([])
})

test('every route lists each status it answers, a 2xx among them', async () => {
  const statuses = Object.fromEntries(
    (await operations()).map((o) => [o.route, Object.keys(o.responses).join(' ')]),
  )
  expect(statuses).toEqual({
    'GET /health': '200 500 503',
    'POST /notes': '201 400 401 422 500 503',
    'GET /notes': '200 401 500 503',
    'GET /notes/events': '200 401 500 503',
    'POST /notes/summaries': '200 401 404 422 500 503',
    'POST /notes/{id}/summary': '200 401 404 422 500 503',
    'GET /notes/{id}': '200 401 404 422 500 503',
    'POST /telemetry/{signal}': '202 400 401 413 422 429 500 502 503 504',
  })
})

test('errors are problem documents and the stream an event stream', async () => {
  for (const { route, responses } of await operations()) {
    for (const [status, { content }] of Object.entries(responses)) {
      const stream = route === 'GET /notes/events' && status === '200'
      const problem = Number(status) >= 400 && !(route === 'GET /health' && status === '503')
      const type = problem ? 'application/problem+json' : 'application/json'
      expect([route, status, Object.keys(content ?? {})]).toEqual([
        route,
        status,
        [stream ? 'text/event-stream' : type],
      ])
    }
  }
})

test('the command exits 1 and prints the first differing byte; --write mends the file, and a second run passes', async () => {
  const file = join(directory, 'openapi.json')
  await Bun.write(file, '{}\n')
  const printed: string[] = []
  expect(await run([], (text) => printed.push(text), file)).toBe(1)
  expect(printed.join('')).toContain('differs from the routes at byte')
  expect(await run(['--write'], (text) => printed.push(text), file)).toBe(0)
  expect(await run([], (text) => printed.push(text), file)).toBe(0)
  expect(await Bun.file(file).text()).toBe(await Bun.file(SPEC_FILE).text())
})
