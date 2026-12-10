import { expect, test } from 'bun:test'
import { Elysia, t } from 'elysia'
import { bearer, matchToken, parseTokens } from '../../src/elysia/index.ts'

const first = 'a'.repeat(32)
const second = `b:${'b'.repeat(32)}`

test('each entry is a name and the rest, colons included', () => {
  const tokens = parseTokens(` ci:${first} , cron:${second},`)
  expect(tokens.map((token) => token.name)).toEqual(['ci', 'cron'])
  expect(matchToken(tokens, first)).toBe('ci')
  expect(matchToken(tokens, second)).toBe('cron')
  expect(matchToken(tokens, `${first}x`)).toBeUndefined()
  expect(matchToken(tokens, '')).toBeUndefined()
})

test.each([
  ['', 'API_TOKENS needs at least one'],
  ['c'.repeat(40), 'API_TOKENS entry 1 is not a name:token pair'],
  [`:${first}`, 'API_TOKENS entry 1 is not a name:token pair'],
  [`ci:${'c'.repeat(31)}`, 'API_TOKENS entry 1: a token needs at least 32 characters'],
  [`ci:${first},ci:${second}`, 'API_TOKENS entry 2 repeats a name'],
  [`ci: ${first}`, 'API_TOKENS entry 1: a token holds no whitespace'],
])('refuses %p at boot and names the key', (value, message) => {
  expect(() => parseTokens(value, 'API_TOKENS')).toThrow(message)
})

test('a refusal never quotes the entry, and the key is optional', () => {
  const secret = 'c'.repeat(31)
  expect(() => parseTokens(`ci:${secret}`, 'API_TOKENS')).not.toThrow(secret)
  expect(() => parseTokens(`ci:${secret}`)).toThrow('entry 1: a token needs')
  try {
    parseTokens(`ci:${first},ci:${first}`, 'API_TOKENS')
  } catch (error) {
    expect(String(error)).not.toContain(first)
  }
})

function setup() {
  const ran: string[] = []
  const app = new Elysia()
    .use(bearer({ tokens: parseTokens(`ci:${first},cron:${second}`), publicPaths: ['/health'] }))
    .get('/health', () => 'ok')
    .get('/private', ({ caller }) => {
      ran.push('private')
      return { caller }
    })
    .post('/private', { body: t.Object({ n: t.Number() }) }, () => {
      ran.push('post')
      return 'open'
    })
  const call = (path: string, init: RequestInit & { as?: string | null } = {}) => {
    const { as = first, ...rest } = init
    const headers = new Headers(rest.headers)
    if (as !== null) headers.set('authorization', `Bearer ${as}`)
    return app.handle(new Request(`http://localhost${path}`, { ...rest, headers }))
  }
  return { app, call, ran }
}

test('no token answers 401 with a challenge and a problem document, and runs no handler', async () => {
  const { call, ran } = setup()
  const response = await call('/private', { as: null })
  expect(response.status).toBe(401)
  expect(response.headers.get('www-authenticate')).toBe('Bearer')
  expect(response.headers.get('content-type')).toBe('application/problem+json')
  expect(await response.json()).toEqual({
    type: 'unauthorized',
    title: 'Unauthorized',
    status: 401,
    detail: 'A valid bearer token is required.',
  })
  expect(ran).toEqual([])
})

test('a wrong token answers 401 and the body repeats nothing of the request', async () => {
  const { call, ran } = setup()
  const wrong = 'z'.repeat(32)
  const response = await call('/private?key=SECRET-query', { as: wrong })
  expect(response.status).toBe(401)
  const text = await response.text()
  expect(text).not.toContain(wrong)
  expect(text).not.toContain('SECRET-query')
  expect(ran).toEqual([])
})

test('the right token answers 200 with the caller name, never the token, in context', async () => {
  const { call } = setup()
  const response = await call('/private', { as: second })
  expect(await response.json()).toEqual({ caller: 'cron' })
  const lower = await call('/private').then((answer) => answer.json())
  expect(lower).toEqual({ caller: 'ci' })
  const scheme = await call('/private', { as: null, headers: { authorization: `bearer ${first}` } })
  expect(scheme.status).toBe(200)
})

test('a public path answers without a token, and only that exact path', async () => {
  const { call } = setup()
  expect((await call('/health', { as: null })).status).toBe(200)
  expect((await call('/health/more', { as: null })).status).toBe(401)
  expect((await call('/health?x=1', { as: null })).status).toBe(200)
})

test('onCaller names the caller of a request refused before the handler', async () => {
  const named: string[] = []
  const app = new Elysia()
    .use(
      bearer({
        tokens: parseTokens(`ci:${first}`),
        publicPaths: ['/health'],
        onCaller: ({ caller, request }) => named.push(`${caller} ${new URL(request.url).pathname}`),
      }),
    )
    .get('/health', () => 'ok')
    .post('/private', { body: t.Object({ n: t.Number() }) }, () => 'open')
  const post = (path: string, body: string, token = first) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        body,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      }),
    )
  expect((await post('/private', '{}')).status).toBe(422)
  expect((await post('/private', '{')).status).toBe(400)
  expect((await post('/nothing', '{}')).status).toBe(404)
  expect(named).toEqual(['ci /private', 'ci /private', 'ci /nothing'])

  expect((await post('/private', '{}', 'z'.repeat(32))).status).toBe(401)
  const probe = new Request('http://localhost/health', {
    headers: { authorization: `Bearer ${first}` },
  })
  expect((await app.handle(probe)).status).toBe(200)
  expect(named).toHaveLength(3)
})

// The guard is in onRequest. In onTransform an unknown path answers 404, a broken body 400 and a returned
// refusal runs the handler (docs/spikes/s1.md); in onBeforeHandle a bad body answers 422 before 401.
test('the guard runs before routing and parsing: a stranger learns nothing of the routes', async () => {
  const { call, ran } = setup()
  const answers = [
    await call('/nothing', { as: null }),
    await call('/private', {
      as: null,
      method: 'POST',
      body: '{',
      headers: { 'content-type': 'application/json' },
    }),
    await call('/private', {
      as: null,
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    }),
    await call('/private', { as: null, method: 'HEAD' }),
    await call('/private', { as: null, method: 'OPTIONS' }),
  ]
  expect(answers.map((answer) => answer.status)).toEqual([401, 401, 401, 401, 401])
  expect(ran).toEqual([])
})

test('the same guard in onTransform would answer differently: the pin above has teeth', async () => {
  const guarded = new Elysia()
    // A returned refusal that the hook's type does not allow: it is what a guard in onTransform would try.
    .onTransform(() => new Response('denied', { status: 401 }) as never)
    .get('/private', () => 'open')
  const unknown = await guarded.handle(new Request('http://localhost/nothing'))
  const known = await guarded.handle(new Request('http://localhost/private'))
  expect([unknown.status, await known.text()]).toEqual([404, 'open'])
})
