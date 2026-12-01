/** The route shape: the whole app on fakes, through `handle`. No port, no database. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { expect, test } from 'bun:test'
import { createApp, type AppDeps } from '../src/app.ts'
import { memoryNotes, type MemoryTx } from '../src/ports/fakes.ts'
import { fakeNotePorts } from './support/ports.ts'

const token = 'a'.repeat(32)

function setup(overrides: Partial<AppDeps<MemoryTx>> = {}) {
  const reported: unknown[] = []
  const deps: AppDeps<MemoryTx> = {
    health: createHealth('abc'),
    tokens: parseTokens(`ci:${token}`),
    notes: fakeNotePorts(),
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
  expect([ok.status, await ok.json()]).toEqual([200, { status: 'ok', version: 'abc', reasons: [] }])
  deps.health.drain()
  const draining = await call('/health', { as: null })
  expect([draining.status, await draining.json()]).toEqual([
    503,
    { status: 'draining', version: 'abc', reasons: [] },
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
  // One grapheme to `maxLength`, 2002 code points to store.
  ['one grapheme of too many code points', JSON.stringify({ body: `e${'\u0301'.repeat(2001)}` })],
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
    { type: 'note_not_found', title: 'Not Found', status: 404, detail: 'No note has this id.' },
  ])
  expect((await call('/notes/nope')).status).toBe(422)
  // The store's column takes no URN: refused at the route, not as a failed query.
  expect((await call(`/notes/urn:uuid:${crypto.randomUUID()}`)).status).toBe(422)
  expect(await (await call('/nothing')).json()).toMatchObject({ type: 'not_found', status: 404 })
})

test.each([
  ['a body that does not match', '{"body":1}', 422, 'validation', 'Unprocessable Content'],
  ['a body that is no JSON', '{', 400, 'bad_request', 'Bad Request'],
])(
  'answers %s with exactly type, title, status and detail',
  async (_name, body, status, type, title) => {
    const { call, reported } = setup()
    const response = await call('/notes', { body })
    expect([response.status, response.headers.get('content-type')]).toEqual([
      status,
      'application/problem+json',
    ])
    const detail =
      status === 422
        ? 'The request body does not match its schema.'
        : 'The request could not be read.'
    // Nothing of the schema or the input, with or without NODE_ENV=production.
    expect(await response.json()).toEqual({ type, title, status, detail })
    expect(reported).toEqual([])
  },
)

test('a degraded health report keeps its reasons', async () => {
  const { deps, call } = setup()
  deps.health.setReason('queue', 'queue_stalled')
  const response = await call('/health', { as: null })
  expect([response.status, await response.json()]).toEqual([
    200,
    { status: 'degraded', version: 'abc', reasons: ['queue_stalled'] },
  ])
})

test('an unexpected error is reported and answers a bare 500', async () => {
  const failure = new Error('secret detail')
  const { call, reported } = setup({
    notes: { ...fakeNotePorts(), notes: { ...memoryNotes(), list: () => Promise.reject(failure) } },
  })
  const response = await call('/notes')
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({
    type: 'internal_server_error',
    title: 'Internal Server Error',
    status: 500,
    detail: 'The server could not complete the request.',
  })
  expect(reported).toEqual([failure])
})

test('an answer that breaks its response schema is a bare 500', async () => {
  const stored = { id: 'not-a-uuid', body: 'secret detail', createdAt: new Date(0) }
  const { call, reported } = setup({
    notes: { ...fakeNotePorts(), notes: { ...memoryNotes(), list: async () => [stored] } },
  })
  const response = await call('/notes')
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('secret')
  expect(reported).toHaveLength(1)
})
