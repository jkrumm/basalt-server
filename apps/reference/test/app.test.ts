/** The route shape: the whole app on fakes, through `handle`. No port, no database. */
import { expect, test } from 'bun:test'
import { createApp, type AppDeps } from '../src/app.ts'
import { createHealth } from '../src/app/health.ts'
import { parseTokens } from '../src/app/tokens.ts'
import { manualClock, memoryNotes, sequentialIds } from '../src/ports/fakes.ts'

const token = 'a'.repeat(32)

function setup(overrides: Partial<AppDeps> = {}) {
  const reported: unknown[] = []
  const deps: AppDeps = {
    health: createHealth('abc'),
    tokens: parseTokens(`ci:${token}`),
    notes: {
      notes: memoryNotes(),
      clock: manualClock('2026-03-01T10:00:00.000Z'),
      ids: sequentialIds(),
    },
    report: (error) => reported.push(error),
    ...overrides,
  }
  const app = createApp(deps)
  const call = (
    path: string,
    init: { body?: string; as?: string | null; method?: string } = {},
  ) => {
    const bearer = init.as === undefined ? token : init.as
    return app.handle(
      new Request(`http://localhost${path}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
    )
  }
  return { app, deps, call, reported }
}

test('health needs no token and answers 503 while draining', async () => {
  const { deps, call } = setup()
  const ok = await call('/health', { as: null })
  expect([ok.status, await ok.json()]).toEqual([200, { status: 'ok', version: 'abc' }])
  deps.health.drain()
  const draining = await call('/health', { as: null })
  expect([draining.status, await draining.json()]).toEqual([
    503,
    { status: 'draining', version: 'abc' },
  ])
})

test.each([
  ['no token', '/notes', { as: null }],
  ['a wrong token', '/notes', { as: 'b'.repeat(32) }],
  ['an unknown path', '/nothing', { as: null }],
  ['a longer path than the public one', '/health/more', { as: null }],
  ['a wrong body without a token', '/notes', { as: null, body: '{}' }],
  ['a broken body without a token', '/notes', { as: null, body: '{' }],
  ['HEAD', '/notes', { as: null, method: 'HEAD' }],
  ['OPTIONS', '/notes', { as: null, method: 'OPTIONS' }],
])('answers 401 to %s', async (_name, path, init) => {
  const { call } = setup()
  const response = await call(path, init)
  expect(response.status).toBe(401)
  expect(response.headers.get('www-authenticate')).toBe('Bearer')
  expect(response.headers.get('content-type')).toBe('application/problem+json')
})

test('the caller name, never the token, is on the request context', async () => {
  const { app } = setup()
  const probe = app.get('/whoami', ({ caller }) => ({ caller }))
  const response = await probe.handle(
    new Request('http://localhost/whoami', { headers: { authorization: `bearer ${token}` } }),
  )
  expect(await response.json()).toEqual({ caller: 'ci' })
})

test('creates, reads and lists a note', async () => {
  const { call } = setup()
  const created = await call('/notes', { body: JSON.stringify({ body: 'hello' }) })
  const note = {
    id: '00000000-0000-4000-8000-000000000001',
    body: 'hello',
    createdAt: '2026-03-01T10:00:00.000Z',
  }
  expect([created.status, await created.json()]).toEqual([201, note])
  expect(await (await call(`/notes/${note.id}`)).json()).toEqual(note)
  expect(await (await call('/notes')).json()).toEqual({ notes: [note] })
})

test.each([
  ['no body field', '{}'],
  ['an empty body', '{"body":""}'],
  ['a body over the limit', JSON.stringify({ body: 'x'.repeat(2001) })],
  ['a NUL character', JSON.stringify({ body: 'a\u0000b' })],
])('refuses %s with 422', async (_name, body) => {
  const { call } = setup()
  const response = await call('/notes', { body })
  expect(response.status).toBe(422)
  expect(response.headers.get('content-type')).toBe('application/problem+json')
})

test('takes a body of exactly the limit', async () => {
  const { call } = setup()
  const response = await call('/notes', { body: JSON.stringify({ body: 'x'.repeat(2000) }) })
  expect(response.status).toBe(201)
})

test('an unknown note is a 404 problem, a malformed id a 422', async () => {
  const { call } = setup()
  const missing = await call(`/notes/${crypto.randomUUID()}`)
  expect(missing.headers.get('content-type')).toBe('application/problem+json')
  expect([missing.status, await missing.json()]).toEqual([
    404,
    { type: 'note_not_found', code: 'note_not_found', title: 'Note not found', status: 404 },
  ])
  expect((await call('/notes/nope')).status).toBe(422)
  expect((await call('/nothing')).status).toBe(404)
})

test('an unexpected error is reported and answers a bare 500', async () => {
  const failure = new Error('secret detail')
  const { call, reported } = setup({
    notes: {
      notes: { ...memoryNotes(), list: () => Promise.reject(failure) },
      clock: manualClock('2026-03-01T10:00:00.000Z'),
      ids: sequentialIds(),
    },
  })
  const response = await call('/notes')
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({
    type: 'internal_server_error',
    code: 'internal_server_error',
    title: 'Internal Server Error',
    status: 500,
  })
  expect(reported).toEqual([failure])
})
