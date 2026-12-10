import { expect, test } from 'bun:test'
import { Elysia, t } from 'elysia'
import { PROBLEM_TYPE, problemFromError } from '../../src/elysia/index.ts'

const reported: unknown[] = []
const thrown = new Error('secret connection string')
const conflict = Object.assign(new Error('secret row'), { status: 409 })
const unavailable = Object.assign(new Error('secret upstream'), { status: 502 })

const app = new Elysia()
  .onError(({ error }) => problemFromError(error, (each) => reported.push(each)))
  .get('/query', { query: t.Object({ n: t.Number() }) }, ({ query }) => query)
  .get('/defect', () => {
    throw thrown
  })
  .get('/conflict', () => {
    throw conflict
  })
  .get('/unavailable', () => {
    throw unavailable
  })

async function answer(path: string) {
  reported.length = 0
  const response = await app.handle(new Request(`http://localhost${path}`))
  expect(response.headers.get('content-type')).toBe(PROBLEM_TYPE)
  return { status: response.status, body: await response.json() }
}

test('a validation answers 422 and names the part that failed', async () => {
  expect(await answer('/query?n=secret')).toEqual({
    status: 422,
    body: {
      type: 'validation',
      title: 'Unprocessable Content',
      status: 422,
      detail: 'The request query does not match its schema.',
    },
  })
  expect(reported).toEqual([])
})

test('an unknown route answers 404 not_found', async () => {
  expect(await answer('/nothing')).toEqual({
    status: 404,
    body: {
      type: 'not_found',
      title: 'Not Found',
      status: 404,
      detail: 'No route serves this request.',
    },
  })
  expect(reported).toEqual([])
})

test.each([
  ['a thrown error', '/defect', thrown],
  ['an error with a status from 500', '/unavailable', unavailable],
])('%s answers 500, is reported once and stays out of the body', async (_name, path, error) => {
  expect(await answer(path)).toEqual({
    status: 500,
    body: {
      type: 'internal_server_error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'The server could not complete the request.',
    },
  })
  expect(reported).toEqual([error])
})

test('an error with a client status keeps it, as bad_request, and is not reported', async () => {
  expect(await answer('/conflict')).toEqual({
    status: 409,
    body: {
      type: 'bad_request',
      title: 'Bad Request',
      status: 409,
      detail: 'The request could not be read.',
    },
  })
  expect(reported).toEqual([])
})
