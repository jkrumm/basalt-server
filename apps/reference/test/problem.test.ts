/** A server without Effect answers every error with one hook: `problemFromError` on a real Elysia app. */
import { expect, test } from 'bun:test'
import { problemFromError } from 'basalt-server/elysia'
import { Elysia, t } from 'elysia'

const reported: unknown[] = []
const defect = new Error('secret connection string')

const app = new Elysia()
  .onError(({ error }) => problemFromError(error, (each) => reported.push(each)))
  .get('/query', { query: t.Object({ n: t.Number() }) }, ({ query }) => query)
  .get('/defect', () => {
    throw defect
  })

test.each([
  ['/query?n=x', 422, 'validation'],
  ['/nothing', 404, 'not_found'],
  ['/defect', 500, 'internal_server_error'],
])('%s answers %i %s', async (path, status, type) => {
  reported.length = 0
  const response = await app.handle(new Request(`http://localhost${path}`))
  expect(response.status).toBe(status)
  const body = await response.text()
  expect(JSON.parse(body)).toMatchObject({ status, type })
  expect(body).not.toContain('secret')
  expect(reported).toEqual(status === 500 ? [defect] : [])
})
