import { expect, test } from 'bun:test'
import { Elysia, t } from 'elysia'
import { createGuard } from '../../src/elysia/bearer.ts'
import { bearer, matchToken, parseTokens, type Door } from '../../src/elysia/index.ts'
import { until } from '../../src/test-kit/index.ts'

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

function doors(authenticate: (request: Request) => Door | Promise<Door>) {
  const asked: string[] = []
  const named: string[] = []
  const ran: string[] = []
  const app = new Elysia()
    .onError(() => new Response('failed', { status: 500 }))
    .use(
      bearer({
        tokens: parseTokens(`ci:${first}`),
        publicPaths: ['/health'],
        authenticate: (request) => {
          asked.push(new URL(request.url).pathname)
          return authenticate(request)
        },
        onCaller: ({ caller }) => named.push(caller),
      }),
    )
    .get('/health', () => 'ok')
    .get('/private', ({ caller }) => {
      ran.push('private')
      return { caller }
    })
    .post('/private', { body: t.Object({ n: t.Number() }) }, () => {
      ran.push('post')
      return 'open'
    })
  const call = (path: string, headers: Record<string, string> = {}, body?: string) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { method: 'POST', body }),
      }),
    )
  return { asked, call, named, ran }
}

const session = (request: Request) =>
  request.headers.get('cookie') === 'session=good' ? 'browser' : undefined
const cookie = { cookie: 'session=good' }

test('authenticate admits a request with no token, under its name', async () => {
  const { call, named } = doors(session)
  const response = await call('/private', cookie)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ caller: 'browser' })
  const wrongToken = await call('/private', { ...cookie, authorization: `Bearer ${second}` })
  expect(await wrongToken.json()).toEqual({ caller: 'browser' })
  expect(named).toEqual(['browser', 'browser'])
})

test('a valid token and a public path never ask authenticate', async () => {
  const { asked, call } = doors(session)
  const response = await call('/private', { ...cookie, authorization: `Bearer ${first}` })
  expect(await response.json()).toEqual({ caller: 'ci' })
  expect((await call('/health')).status).toBe(200)
  expect(asked).toEqual([])
})

test('authenticate refusing keeps routes and bodies from a stranger', async () => {
  const { asked, call, named, ran } = doors(session)
  const answers = [
    await call('/private'),
    await call('/nothing'),
    await call('/private', {}, '{'),
    await call('/private', {}, '{}'),
  ]
  expect(answers.map((answer) => answer.status)).toEqual([401, 401, 401, 401])
  expect(answers[0]?.headers.get('www-authenticate')).toBe('Bearer')
  expect(asked).toEqual(['/private', '/nothing', '/private', '/private'])
  expect([named, ran]).toEqual([[], []])
})

test.each([
  ['an empty name', ''],
  ['null', null],
  ['true', true],
  ['a promise of null', Promise.resolve(null)],
  ['an object with no name', { caller: undefined }],
  ['an object with an empty name', { caller: '' }],
  ['an object with a number', { caller: 7 }],
])('%s from a loosely typed hook admits nothing', async (_, answer) => {
  const { call, ran } = doors(() => answer as never)
  expect((await call('/private', cookie)).status).toBe(401)
  expect(ran).toEqual([])
})

test('an async authenticate that resolves a name admits and names the caller', async () => {
  const { call, named, ran } = doors(async (request) => {
    await Promise.resolve()
    return session(request)
  })
  const response = await call('/private', cookie)
  expect([response.status, await response.json()]).toEqual([200, { caller: 'browser' }])
  expect((await call('/private')).status).toBe(401)
  expect([named, ran]).toEqual([['browser'], ['private']])
})

test('a Set-Cookie from authenticate reaches the response on both paths', async () => {
  const cookies = new Headers()
  cookies.append('set-cookie', 'session=fresh; Path=/; HttpOnly')
  cookies.append('set-cookie', 'theme=dark; Path=/')
  cookies.set('x-session', 'refreshed')
  const { call, ran } = doors(async (request) => {
    await Promise.resolve()
    return { caller: session(request), headers: cookies }
  })
  for (const [headers, status] of [
    [cookie, 200],
    [{}, 401],
  ] as const) {
    const response = await call('/private', headers)
    expect(response.status).toBe(status)
    expect(response.headers.getSetCookie()).toEqual([
      'session=fresh; Path=/; HttpOnly',
      'theme=dark; Path=/',
    ])
    expect(response.headers.get('x-session')).toBe('refreshed')
  }
  const refused = await call('/private')
  expect(refused.headers.get('www-authenticate')).toBe('Bearer')
  expect(refused.headers.get('content-type')).toBe('application/problem+json')
  expect(ran).toEqual(['private'])
})

test('a cleared cookie rides a refusal with a plain header record', async () => {
  const { call } = doors(() => ({
    caller: undefined,
    headers: { 'set-cookie': 'session=; Max-Age=0; Path=/' },
  }))
  const response = await call('/private', cookie)
  expect(response.status).toBe(401)
  expect(response.headers.getSetCookie()).toEqual(['session=; Max-Age=0; Path=/'])
})

test('the guard stays a synchronous hook unless authenticate returns a promise', async () => {
  // Elysia 2 rc.5 answers 500 to a route's first request behind an async onRequest and autoHead (MIGRATING.md).
  const hook = (authenticate: (request: Request) => Door | Promise<Door>) => {
    const { onRequest } = createGuard({
      tokens: parseTokens(`ci:${first}`),
      publicPaths: [],
      authenticate,
    })
    return (headers: Record<string, string>) =>
      onRequest({
        request: new Request('http://localhost/private', { headers }),
        set: { headers: {} },
      })
  }
  const sync = hook(session)
  expect(sync({ authorization: `Bearer ${first}` })).toBeUndefined()
  expect(sync(cookie)).toBeUndefined()
  expect(sync({})).toBeInstanceOf(Response)
  const promised = hook(() => Promise.resolve('browser'))
  expect(promised({ authorization: `Bearer ${first}` })).toBeUndefined()
  const pending = promised(cookie)
  expect(pending).toBeInstanceOf(Promise)
  expect(await pending).toBeUndefined()
})

test('a rejection from authenticate admits nothing and is the server’s own error', async () => {
  const { call, named, ran } = doors(() => Promise.reject(new Error('session store down')))
  expect((await call('/private', cookie)).status).toBe(500)
  expect((await call('/private', cookie, '{"n":1}')).status).toBe(500)
  expect([named, ran]).toEqual([[], []])
})

test('a throw from authenticate admits nothing and is the server’s own error', async () => {
  const { call, named, ran } = doors(() => {
    throw new Error('session store down')
  })
  expect((await call('/private', cookie)).status).toBe(500)
  expect((await call('/private', cookie, '{"n":1}')).status).toBe(500)
  expect([named, ran]).toEqual([[], []])
})

test('tokens may be empty when authenticate is the only door', async () => {
  const app = new Elysia()
    .use(bearer({ tokens: [], publicPaths: [], authenticate: session }))
    .get('/private', ({ caller }) => caller ?? '')
  const call = (headers: Record<string, string>) =>
    app.handle(new Request('http://localhost/private', { headers }))
  expect(await (await call(cookie)).text()).toBe('browser')
  expect((await call({ authorization: `Bearer ${first}` })).status).toBe(401)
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

function shell(guardedPrefixes?: readonly string[]) {
  const logged: unknown[] = []
  const asked: string[] = []
  const app = new Elysia()
    .onAfterResponse('global', ({ set }) => {
      logged.push(set.status)
    })
    .use(
      bearer({
        tokens: parseTokens(`ci:${first}`),
        publicPaths: ['/api/health'],
        ...(guardedPrefixes === undefined ? {} : { guardedPrefixes }),
        authenticate: (request) => {
          asked.push(new URL(request.url).pathname)
          return undefined
        },
      }),
    )
    .get('/api', () => 'api')
    .get('/api/health', () => 'ok')
    .post('/api/notes', { body: t.Object({ n: t.Number() }) }, () => 'made')
    .get('/*', ({ path }) => `shell ${path}`)
  const status = async (path: string, body?: string) => {
    const init =
      body === undefined
        ? {}
        : { method: 'POST', body, headers: { 'content-type': 'application/json' } }
    return (await app.handle(new Request(`http://localhost${path}`, init))).status
  }
  return { app, asked, logged, status }
}

test('with a guarded prefix, everything outside it is admitted and asks no door', async () => {
  const { asked, status } = shell(['/api'])
  for (const path of ['/', '/library', '/assets/app.3f2a.js', '/apix', '/API']) {
    expect([path, await status(path)]).toEqual([path, 200])
  }
  expect(await status('/api/health')).toBe(200)
  expect(asked).toEqual([])
})

test.each([['/api'], ['/api/']])('the prefix %s covers itself and all below it', async (prefix) => {
  const { status } = shell([prefix])
  const guarded = ['/api', '/api/', '/api?x=1', '/api/nope', '/api/health/more', '/x/../api/nope']
  for (const path of guarded) expect([path, await status(path)]).toEqual([path, 401])
  expect(await status('/api/notes', '{')).toBe(401)
  expect(await status('/library')).toBe(200)
})

test('without guarded prefixes, or with the root as one, the whole tree is guarded', async () => {
  for (const { status } of [shell(), shell(['/'])]) {
    expect([await status('/'), await status('/library'), await status('/api')]).toEqual([
      401, 401, 401,
    ])
  }
})

function openSubtrees(publicPrefixes: readonly string[], guardedPrefixes?: readonly string[]) {
  const asked: string[] = []
  const app = new Elysia()
    .use(
      bearer({
        tokens: parseTokens(`ci:${first}`),
        publicPaths: ['/api/config'],
        publicPrefixes,
        ...(guardedPrefixes === undefined ? {} : { guardedPrefixes }),
        authenticate: (request) => {
          asked.push(new URL(request.url).pathname)
          return undefined
        },
      }),
    )
    .all('/api/auth/*', () => 'auth')
    .get('/api/s/:share', () => 'share')
    .post('/api/s/:share/report', () => 'report')
    .get('/api/config', () => 'config')
    .get('/api/me', () => 'me')
  const status = async (path: string, method = 'GET') =>
    (await app.handle(new Request(`http://localhost${path}`, { method }))).status
  return { asked, status }
}

test('a public prefix opens its subtree inside a guarded prefix, with no authenticate call', async () => {
  const { asked, status } = openSubtrees(['/api/auth', '/api/s'], ['/api'])
  expect(await status('/api/auth/x')).toBe(200)
  expect(await status('/api/auth/get-session', 'POST')).toBe(200)
  expect(await status('/api/s/y')).toBe(200)
  expect(await status('/api/s/y/report', 'POST')).toBe(200)
  expect(await status('/api/s')).toBe(404)
  expect(asked).toEqual([])
  for (const path of ['/api/other', '/api/me', '/api/nothing', '/api/authx', '/api/sx/y', '/api']) {
    expect([path, await status(path)]).toEqual([path, 401])
  }
  expect(await status('/api/config')).toBe(200)
  expect(asked).toEqual([
    '/api/other',
    '/api/me',
    '/api/nothing',
    '/api/authx',
    '/api/sx/y',
    '/api',
  ])
})

test('a public prefix works with the whole tree guarded, and a trailing slash is the same prefix', async () => {
  for (const prefix of ['/api/auth', '/api/auth/']) {
    const { asked, status } = openSubtrees([prefix])
    expect([
      await status('/api/auth/x'),
      await status('/api/auth'),
      await status('/api/me'),
    ]).toEqual([200, 200, 401])
    expect(asked).toEqual(['/api/me'])
  }
})

test('a public prefix is compared with the router path, case included', async () => {
  const { status } = openSubtrees(['/api/auth'], ['/api'])
  expect(await status('/API/auth/x')).toBe(404)
  expect(await status('/api/AUTH/x')).toBe(401)
})

test.each([[['api']], [['']], [['/']], [['/api/*']], [['/api/:id']], [['//api']], [['/a b']]])(
  'refuses publicPrefixes %p at boot',
  (publicPrefixes) => {
    expect(() => bearer({ tokens: [], publicPaths: [], publicPrefixes })).toThrow('bearer:')
  },
)

test('an empty publicPrefixes opens nothing', async () => {
  const { status } = openSubtrees([], ['/api'])
  expect(await status('/api/auth/x')).toBe(401)
})

test('a refusal is 401 in set.status, for an access log', async () => {
  const { logged, status } = shell()
  await status('/api')
  await until(() => logged.length > 0, 'the access log')
  expect(logged).toEqual([401])
})

test.each([[undefined], ['library']])(
  'a path the router gives as %p is guarded, never public',
  async (path) => {
    const app = new Elysia()
      .onRequest((context) => {
        Object.assign(context, { path })
      })
      .use(bearer({ tokens: [], publicPaths: ['/library'], guardedPrefixes: ['/api'] }))
      .get('/library', () => 'shell')
    expect((await app.handle(new Request('http://localhost/library'))).status).toBe(401)
  },
)

test.each([[[]], [['api']], [['']], [['/api/*']], [['/api/:id']], [['//api']], [['/a b']]])(
  'refuses guardedPrefixes %p at boot',
  (guardedPrefixes) => {
    expect(() => bearer({ tokens: [], publicPaths: [], guardedPrefixes })).toThrow('bearer:')
  },
)
