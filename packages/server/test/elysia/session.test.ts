import { expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { bearer, readSignedCookie } from '../../src/elysia/index.ts'

const secret = 's'.repeat(40)

/** The Cookie header a browser would send back after a real Elysia app signed `session`. */
async function issued(value: string, cookie: object = { secrets: secret, sign: ['session'] }) {
  const app = new Elysia({ cookie }).get('/login', ({ cookie: jar }) => {
    jar.session!.value = value
    return 'in'
  })
  const response = await app.handle(new Request('http://localhost/login'))
  return response.headers.getSetCookie()[0]!.split(';')[0]!
}

const asRequest = (cookie?: string) =>
  new Request('http://localhost/api/x', cookie === undefined ? {} : { headers: { cookie } })
const read = (cookie: string | undefined, extra: object = {}) =>
  readSignedCookie(asRequest(cookie), { name: 'session', secrets: secret, ...extra })

test('verifies a cookie Elysia signed, a JSON value and a value that needs encoding included', async () => {
  expect(read(await issued('abc123'))).toBe('abc123')
  const json = JSON.stringify({ user: 'ann', exp: 1_800_000_000 })
  expect(JSON.parse(read(await issued(json))!)).toEqual({ user: 'ann', exp: 1_800_000_000 })
  expect(read(await issued('a b/c+d;é'))).toBe('a b/c+d;é')
  expect(read(`other=1; ${await issued('abc123')}; last=2`)).toBe('abc123')
})

test('a missing, unsigned, tampered, wrong-secret or foreign cookie is undefined', async () => {
  const good = await issued('abc123')
  expect(read(undefined)).toBeUndefined()
  expect(read('session=abc123')).toBeUndefined()
  expect(read('session=')).toBeUndefined()
  expect(read(good.replace('abc123', 'abc124'))).toBeUndefined()
  expect(read(good.slice(0, -2))).toBeUndefined()
  expect(read('session=%E0%A4%A')).toBeUndefined()
  expect(read(good, { secrets: 'x'.repeat(40) })).toBeUndefined()
  expect(read(good, { secrets: '' })).toBeUndefined()
  expect(read(good, { secrets: [null, ' '] })).toBeUndefined()
  expect(read(good, { name: 'other' })).toBeUndefined()
})

test('a rotation lists the old secret after the new one', async () => {
  const old = await issued('abc123', { secrets: 'o'.repeat(40), sign: ['session'] })
  expect(read(old)).toBeUndefined()
  expect(read(old, { secrets: [secret, 'o'.repeat(40)] })).toBe('abc123')
})

test('an unbound signature, which Elysia still reads by default but never writes, is accepted only with legacy', async () => {
  const bound = await issued('abc123', {
    secrets: secret,
    sign: ['session'],
    legacySignature: false,
  })
  const { createHmac } = await import('node:crypto')
  const legacy = `session=abc123.${createHmac('sha256', secret).update('abc123').digest('base64').replace(/=+$/, '')}`
  expect(read(legacy)).toBeUndefined()
  expect(read(legacy, { legacy: true })).toBe('abc123')
  expect(read(bound)).toBe('abc123')
})

test('bearer adopts a signed-cookie door: the session admits, a tampered cookie is 401 and the handler never runs', async () => {
  const ran: string[] = []
  const app = new Elysia({ cookie: { secrets: secret, sign: ['session'] } })
    .use(
      bearer({
        tokens: [],
        publicPaths: [],
        guardedPrefixes: ['/api'],
        authenticate: (request) => readSignedCookie(request, { name: 'session', secrets: secret }),
      }),
    )
    .get('/api/me', ({ caller }) => {
      ran.push('me')
      return { caller }
    })
    .get('/app', () => 'shell')
  const call = (cookie?: string) =>
    app.handle(
      new Request('http://localhost/api/me', cookie === undefined ? {} : { headers: { cookie } }),
    )
  const good = await issued('ann')
  const ok = await call(good)
  expect(ok.status).toBe(200)
  expect(await ok.json()).toEqual({ caller: 'ann' })
  for (const cookie of [undefined, good.replace('ann', 'bob'), 'session=ann', good.slice(0, -3)]) {
    const refused = await call(cookie)
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toBe('Bearer')
  }
  expect(ran).toEqual(['me'])
  expect((await app.handle(new Request('http://localhost/app'))).status).toBe(200)
})
