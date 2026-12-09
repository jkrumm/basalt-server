/** The route shape: the whole app on fakes, through `handle`. No port, no database. */
import { runner } from 'basalt-server/effect'
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { createApp } from '../src/http/app.ts'
import { upstreamAnswering, upstreamDown } from '../src/services/fakes.ts'
import { Upstream } from '../src/services/upstream.ts'

const TOKEN = 'a'.repeat(32)

function setup(upstream: Layer.Layer<Upstream>) {
  const health = createHealth('abc')
  const reported: unknown[] = []
  const app = createApp({
    health,
    tokens: parseTokens(`ci:${TOKEN}`),
    run: runner(ManagedRuntime.make(upstream)),
    report: (error) => reported.push(error),
  })
  const call = (path: string, token: string | null = TOKEN) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      }),
    )
  return { health, reported, call }
}

test('health needs no token and answers 503 while draining', async () => {
  const { health, call } = setup(upstreamAnswering(204))
  const ok = await call('/health', null)
  expect([ok.status, await ok.json()]).toEqual([200, { status: 'ok', version: 'abc', reasons: [] }])
  health.drain()
  const draining = await call('/health', null)
  expect([draining.status, await draining.json()]).toEqual([
    503,
    { status: 'draining', version: 'abc', reasons: [] },
  ])
})

test.each([
  ['no token', '/upstream', null],
  ['a wrong token', '/upstream', 'b'.repeat(32)],
  ['an unknown path', '/nothing', null],
])('answers 401 to %s', async (_name, path, token) => {
  const response = await setup(upstreamAnswering(204)).call(path, token)
  expect(response.status).toBe(401)
  expect(response.headers.get('www-authenticate')).toBe('Bearer')
  expect(response.headers.get('content-type')).toBe('application/problem+json')
})

test('answers the status the upstream gave', async () => {
  const response = await setup(upstreamAnswering(204)).call('/upstream')
  expect([response.status, await response.json()]).toEqual([200, { status: 204 }])
})

test('an unreachable upstream is a 502 problem that says nothing of the cause', async () => {
  const { call, reported } = setup(upstreamDown('connection refused'))
  const response = await call('/upstream')
  expect([response.status, response.headers.get('content-type'), await response.json()]).toEqual([
    502,
    'application/problem+json',
    {
      type: 'upstream_unavailable',
      title: 'Bad Gateway',
      status: 502,
      detail: 'The upstream service did not answer.',
    },
  ])
  expect(reported).toEqual([])
})

test('a defect is a 500 problem, told to report and not to the client', async () => {
  const defect = new Error('database password is hunter2')
  const { call, reported } = setup(
    Layer.succeed(Upstream, Upstream.of({ check: Effect.die(defect) })),
  )
  const response = await call('/upstream')
  expect([response.status, await response.text()]).toEqual([
    500,
    expect.not.stringContaining('hunter2'),
  ])
  expect(reported).toEqual([defect])
})
