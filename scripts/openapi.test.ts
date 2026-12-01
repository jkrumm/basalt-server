import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSpec, checkSpec, SPEC_FILE } from './openapi.ts'

const directory = await mkdtemp(join(tmpdir(), 'openapi-'))
afterAll(() => rm(directory, { recursive: true, force: true }))

type Responses = Record<string, { content?: Record<string, unknown> }>
type Document = { paths: Record<string, Record<string, { responses: Responses }>> }

const document = async (): Promise<Document> => JSON.parse(await buildSpec())

const operations = async () =>
  Object.entries((await document()).paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, { responses }]) => ({
      route: `${method.toUpperCase()} ${path}`,
      responses,
    })),
  )

test('the committed file is what the routes say, and two builds are the same bytes', async () => {
  expect(await buildSpec()).toBe(await buildSpec())
  expect(await checkSpec({ file: SPEC_FILE, write: false })).toBeUndefined()
})

test('every route lists each status it answers, a 2xx among them', async () => {
  const statuses = Object.fromEntries(
    (await operations()).map((o) => [o.route, Object.keys(o.responses).join(' ')]),
  )
  expect(statuses).toEqual({
    'GET /health': '200 500 503',
    'POST /notes': '201 400 401 422 500',
    'GET /notes': '200 401 500',
    'GET /notes/events': '200 401 500',
    'GET /notes/{id}': '200 401 404 422 500',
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

const fixed = (text: string) => () => Promise.resolve(text)

test('a file that differs fails with the first differing byte; --write mends it', async () => {
  const file = join(directory, 'openapi.json')
  const build = fixed('{"a":1}\n')
  expect(await checkSpec({ file, write: false, build })).toContain('at byte 0: run `make spec`')
  expect(await checkSpec({ file, write: true, build })).toBeUndefined()
  expect(await checkSpec({ file, write: false, build })).toBeUndefined()
  const changed = fixed('{"a":2}\n')
  expect(await checkSpec({ file, write: false, build: changed })).toContain('at byte 5')
})

test('two builds that differ fail, and nothing is written', async () => {
  const file = join(directory, 'unstable.json')
  let count = 0
  const build = () => Promise.resolve(String((count += 1)))
  expect(await checkSpec({ file, write: true, build })).toBe('two builds of one run differ')
  expect(await Bun.file(file).exists()).toBe(false)
})
