/** The route shape: the whole app on fakes, through `handle`. No port, no database. */
import { expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { Note } from '../src/core/notes.ts'
import { NoteStore } from '../src/services/notes.ts'
import { fakeApp, TOKEN as token } from './support/app.ts'

/** A note store whose list answers `list`. */
const listing = (list: Effect.Effect<readonly Note[]>) =>
  Layer.succeed(
    NoteStore,
    NoteStore.of({
      insert: () => Effect.void,
      find: () => Effect.succeed(undefined),
      list: () => list,
      deleteCreatedBefore: () => Effect.succeed(0),
    }),
  )

async function setup(
  options: { readonly notes?: Layer.Layer<NoteStore>; readonly sessionSecret?: string } = {},
) {
  const { app, health, reported } = await fakeApp(options)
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
  return { app, health, call, reported }
}

test('health needs no token and answers 503 while draining', async () => {
  const { health, call } = await setup()
  const ok = await call('/health', { as: null })
  expect([ok.status, await ok.json()]).toEqual([200, { status: 'ok', version: 'abc', reasons: [] }])
  health.drain()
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
  const { call } = await setup()
  const response = await call(path, init)
  expect(response.status).toBe(401)
  expect(response.headers.get('www-authenticate')).toBe('Bearer')
  expect(response.headers.get('content-type')).toBe('application/problem+json')
})

test('the caller name, never the token, is on the request context', async () => {
  const { app } = await setup()
  const probe = app.get('/whoami', ({ caller }) => ({ caller }))
  const response = await probe.handle(
    new Request('http://localhost/whoami', { headers: { authorization: `bearer ${token}` } }),
  )
  expect(await response.json()).toEqual({ caller: 'ci' })
})

const SECRET = 's'.repeat(40)

/** The `session` cookie as Elysia signs it for `ann`. */
async function sessionCookie() {
  const login = new Elysia({ cookie: { secrets: SECRET, sign: ['session'] } }).get(
    '/login',
    ({ cookie }) => {
      cookie['session']!.value = 'ann'
      return 'in'
    },
  )
  const response = await login.handle(new Request('http://localhost/login'))
  return response.headers.getSetCookie()[0]!.split(';')[0]!
}

/** A note posted through the cookie door (or with the token) with these headers; TLS ends before the app. */
async function postWith(headers: Record<string, string>) {
  const { app } = await setup({ sessionSecret: SECRET })
  const response = await app.handle(
    new Request('http://localhost/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: await sessionCookie(), ...headers },
      body: '{"body":"hello"}',
    }),
  )
  return response.status
}

test.each([
  ['a foreign origin', { origin: 'https://evil.example' }],
  ['an opaque origin', { origin: 'null' }],
  ['a sibling site', { 'sec-fetch-site': 'same-site', origin: 'http://localhost' }],
])('a valid cookie is refused to %s', async (_name, headers) => {
  expect(await postWith(headers)).toBe(401)
})

test.each([
  ['an https origin of its own host', { origin: 'https://localhost' }],
  ['a same-origin fetch', { 'sec-fetch-site': 'same-origin' }],
  ['a client that is no browser', {}],
  ['a token request of another origin', { authorization: `Bearer ${token}`, origin: 'null' }],
])('takes %s', async (_name, headers) => {
  expect(await postWith(headers)).toBe(201)
})

test('a foreign upgrade is refused though it is a GET; a foreign read is not', async () => {
  const { app } = await setup({ sessionSecret: SECRET })
  const cookie = await sessionCookie()
  const status = async (path: string, headers: Record<string, string>) => {
    const request = new Request(`http://localhost${path}`, {
      headers: { cookie, origin: 'https://evil.example', ...headers },
    })
    return (await app.handle(request)).status
  }
  expect(await status('/notes/socket', { upgrade: 'websocket' })).toBe(401)
  expect(await status('/notes', {})).toBe(200)
})

test('a session cookie Elysia signed admits, a tampered one is 401 and a cookie never opens a server without the secret', async () => {
  const issued = await sessionCookie()
  const session = await setup({ sessionSecret: SECRET })
  const probe = session.app.get('/me', ({ caller }) => ({ caller }))
  const withCookie = (cookie: string) =>
    probe.handle(new Request('http://localhost/me', { headers: { cookie } }))
  const ok = await withCookie(issued)
  expect([ok.status, await ok.json()]).toEqual([200, { caller: 'ann' }])
  for (const cookie of [issued.replace('ann', 'bob'), 'session=ann', issued.slice(0, -3)]) {
    const refused = await withCookie(cookie)
    expect([refused.status, refused.headers.get('www-authenticate')]).toEqual([401, 'Bearer'])
  }
  const off = await setup()
  const refused = await off.app.handle(
    new Request('http://localhost/notes', { headers: { cookie: issued } }),
  )
  expect(refused.status).toBe(401)
})

test('creates, reads and lists a note', async () => {
  const { call } = await setup()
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
  const { call } = await setup()
  const response = await call('/notes', { body })
  expect(response.status).toBe(422)
  expect(response.headers.get('content-type')).toBe('application/problem+json')
})

test('takes a body of exactly the limit', async () => {
  const { call } = await setup()
  const response = await call('/notes', { body: JSON.stringify({ body: 'x'.repeat(2000) }) })
  expect(response.status).toBe(201)
})

test('an unknown note is a 404 problem, a malformed id a 422', async () => {
  const { call } = await setup()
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
  'answers %s with type, title, status and detail, and the refused fields',
  async (_name, body, status, type, title) => {
    const { call, reported } = await setup()
    const response = await call('/notes', { body })
    expect([response.status, response.headers.get('content-type')]).toEqual([
      status,
      'application/problem+json',
    ])
    const detail =
      status === 422
        ? 'The request body does not match its schema.'
        : 'The request could not be read.'
    // Nothing of the input, with or without NODE_ENV=production.
    const fields = status === 422 ? { fieldErrors: { body: expect.any(String) } } : {}
    expect(await response.json()).toEqual({ type, title, status, detail, ...fields })
    expect(reported).toEqual([])
  },
)

test('a degraded health report keeps its reasons', async () => {
  const { health, call } = await setup()
  health.setReason('queue', 'queue_stalled')
  const response = await call('/health', { as: null })
  expect([response.status, await response.json()]).toEqual([
    200,
    { status: 'degraded', version: 'abc', reasons: ['queue_stalled'] },
  ])
})

test('an unexpected error is reported and answers a bare 500', async () => {
  const failure = new Error('secret detail')
  const { call, reported } = await setup({ notes: listing(Effect.die(failure)) })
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
  const { call, reported } = await setup({ notes: listing(Effect.succeed([stored])) })
  const response = await call('/notes')
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('secret')
  expect(reported).toHaveLength(1)
})
