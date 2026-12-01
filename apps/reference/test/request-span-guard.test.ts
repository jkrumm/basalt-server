/** Spike S1, pass mark 7: what a guard's denial answers, by the hook it sits in and by how it denies. */
import { afterAll, expect, test } from 'bun:test'
import { Elysia, HTTPError, status } from 'elysia'
import { problem } from '../src/http/problem.ts'
import { requestSpan } from '../src/telemetry/request-span.ts'
import { adapter, exporter, serverSpans, until } from './support/spans.ts'
import { opentelemetry } from '@elysia/opentelemetry'
import { trace } from '@opentelemetry/api'
import { z } from 'zod'

class Unauthorized extends HTTPError.id('unauthorized', 401) {}
const plain = () => Object.assign(new Error('denied'), { status: 401 })

const denials = {
  'returns a Response': () => problem(401, 'unauthorized', 'Unauthorized'),
  'returns status(401)': () => status(401, 'Unauthorized'),
  'returns an HTTPError with status 401': () => new Unauthorized('denied'),
  'returns an Error with a status field': plain,
  'throws an HTTPError with status 401': () => {
    throw new Unauthorized('denied')
  },
  'throws an Error with a status field': () => {
    throw plain()
  },
} satisfies Record<string, () => unknown>

const servers: { stop(force: boolean): unknown }[] = []
afterAll(() => {
  for (const server of servers) void server.stop(true)
})

const span = () =>
  adapter === 'own' ? requestSpan(trace.getTracer('request-span')) : opentelemetry()

async function denied(hook: 'onRequest' | 'onTransform', deny: () => unknown, mode: string) {
  let handled = 0
  let seen = 0
  const guard = mode === 'async' ? async () => deny() as never : () => deny() as never
  const base = new Elysia().use(span()).onError(() => void seen++)
  const guarded = hook === 'onRequest' ? base.onRequest(guard) : base.onTransform(guard)
  const server = guarded
    .get('/private', () => {
      handled++
      return 'open'
    })
    .listen({ port: 0, hostname: '127.0.0.1' }).server!
  servers.push(server)
  exporter.reset()
  const response = await fetch(new URL('/private', server.url))
  await response.arrayBuffer()
  await until(() => serverSpans().length > 0, 500).catch(() => {})
  const unknown = await fetch(new URL('/nothing', server.url))
  await unknown.arrayBuffer()
  return {
    status: response.status,
    handlerRan: handled,
    onErrorRan: seen,
    spanStatusCode: serverSpans()[0]?.attributes['http.response.status_code'],
    unknownPath: unknown.status,
  }
}

/** What a stranger learns before the guard speaks: a broken body, a body of the wrong shape. */
for (const hook of ['onRequest', 'onTransform'] as const) {
  test(`7: a throwing guard in ${hook} answers 401 to a stranger's bad body`, async () => {
    const guard = () => {
      throw new Unauthorized('denied')
    }
    const base = new Elysia().use(span())
    const guarded = hook === 'onRequest' ? base.onRequest(guard) : base.onTransform(guard)
    const server = guarded
      .post('/private', { body: z.object({ body: z.string() }) }, () => 'open')
      .listen({ port: 0, hostname: '127.0.0.1' }).server!
    servers.push(server)
    const answers: number[] = []
    for (const body of ['{', '{}']) {
      const response = await fetch(new URL('/private', server.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      await response.arrayBuffer()
      answers.push(response.status)
    }
    console.log(
      `FIGURE ${adapter} stranger ${hook} | broken body, wrong body | ${JSON.stringify(answers)}`,
    )
    expect(answers).toEqual([401, 401])
  })
}

for (const hook of ['onRequest', 'onTransform'] as const) {
  for (const [name, deny] of Object.entries(denials)) {
    for (const mode of ['sync', 'async']) {
      test(`7: a ${mode} guard in ${hook} that ${name} answers 401`, async () => {
        const result = await denied(hook, deny, mode)
        console.log(
          `FIGURE ${adapter} guard ${hook} | ${name} | ${mode} | ${JSON.stringify(result)}`,
        )
        expect(result.status).toBe(401)
        expect(result.handlerRan).toBe(0)
        expect(result.spanStatusCode).toBe(401)
      })
    }
  }
}
