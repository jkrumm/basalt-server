import { expect, test } from 'bun:test'
import * as Schema from 'effect/Schema'
import { Elysia, t } from 'elysia'
import { PROBLEM_TYPE, problemFromError } from '../../src/elysia/index.ts'

const Order = Schema.Struct({ lines: Schema.Array(Schema.Struct({ qty: Schema.Number })) })
const reported: unknown[] = []
const thrown = new Error('secret connection string')
const conflict = Object.assign(new Error('secret row'), { status: 409 })
const unavailable = Object.assign(new Error('secret upstream'), { status: 502 })

const app = new Elysia()
  .onError(({ error }) => problemFromError(error, (each) => reported.push(each)))
  .get('/query', { query: t.Object({ n: t.Number() }) }, ({ query }) => query)
  .post(
    '/order',
    {
      body: t.Object({
        lines: t.Array(t.Object({ qty: t.Number(), sku: t.String() })),
        note: t.String({ error: 'Say something' }),
        'a/b': t.String(),
      }),
    },
    () => 'ok',
  )
  .post('/standard', { body: Schema.toStandardSchemaV1(Order) }, () => 'ok')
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

async function refuse(path: string, body: unknown) {
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  expect(response.status).toBe(422)
  return await response.text()
}

async function inProduction<Result>(run: () => Promise<Result>): Promise<Result> {
  const before = process.env['NODE_ENV']
  process.env['NODE_ENV'] = 'production'
  try {
    return await run()
  } finally {
    if (before === undefined) delete process.env['NODE_ENV']
    else process.env['NODE_ENV'] = before
  }
}

test.each([
  ['development', <Result>(run: () => Promise<Result>) => run()],
  ['production', inProduction],
])(
  'a refused body names its nested and missing fields, never a value (%s)',
  async (_name, run) => {
    const text = await run(() => refuse('/order', { lines: [{ qty: 's3cret' }], note: 's3cret' }))
    expect(text).not.toContain('s3cret')
    expect(JSON.parse(text)).toMatchObject({
      detail: 'The request body does not match its schema.',
      fieldErrors: {
        'a/b': 'is required',
        'lines[0].sku': 'is required',
        'lines[0].qty': 'must be number',
      },
    })
  },
)

test('the sentence of a schema is the message of its field', async () => {
  const text = await refuse('/order', { lines: [], note: 1, 'a/b': '' })
  expect(JSON.parse(text).fieldErrors).toEqual({ note: 'Say something' })
})

test('a Standard Schema path is named the same way', async () => {
  const text = await refuse('/standard', { lines: [{ qty: 's3cret' }] })
  expect(text).not.toContain('s3cret')
  expect(Object.keys(JSON.parse(text).fieldErrors)).toEqual(['lines[0].qty'])
})

test('a body with no field to name keeps four members', async () => {
  const text = await refuse('/order', 's3cret')
  expect(Object.keys(JSON.parse(text))).toEqual(['type', 'title', 'status', 'detail'])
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
