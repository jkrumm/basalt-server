import { expect, test } from 'bun:test'
import { Elysia, t } from 'elysia'
import { optionalJson } from '../../src/elysia/index.ts'

const app = new Elysia()
  .post(
    '/optional',
    { parse: optionalJson, body: t.Optional(t.Object({ n: t.Number() })) },
    ({ body }) => ({ body: body ?? null }),
  )
  .post('/required', { parse: optionalJson, body: t.Object({ n: t.Number() }) }, ({ body }) => ({
    body,
  }))

const post = (path: string, init: RequestInit = {}) =>
  app.handle(new Request(`http://localhost${path}`, { method: 'POST', ...init }))

test('a POST without a body reaches a handler whose body schema is optional', async () => {
  const response = await post('/optional')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ body: {} })
})

test('an empty JSON or text request reaches the handler too', async () => {
  for (const contentType of ['application/json', 'text/plain']) {
    const response = await post('/optional', { headers: { 'content-type': contentType } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ body: {} })
  }
})

test('a JSON body reaches the handler', async () => {
  const response = await post('/optional', {
    body: '{"n":1}',
    headers: { 'content-type': 'application/json' },
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ body: { n: 1 } })
})

test('a body that is not JSON answers 400', async () => {
  const response = await post('/optional', {
    body: 'hi',
    headers: { 'content-type': 'text/plain' },
  })
  expect(response.status).toBe(400)
})

test('an empty body still fails a required schema', async () => {
  const response = await post('/required')
  expect(response.status).toBe(422)
})
