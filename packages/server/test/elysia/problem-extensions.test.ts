import { expect, test } from 'bun:test'
import { PROBLEM_TYPE, problemResponse } from '../../src/elysia/index.ts'

test('an extension member is in the body beside the four standard ones', async () => {
  const response = problemResponse(
    {
      status: 409,
      type: 'conflict',
      title: 'Conflict',
      detail: 'The document moved on.',
      rev: 'r1',
      problems: [{ path: '/a', ok: false, note: null }],
    },
    { 'x-trace': 't' },
  )
  expect(response.status).toBe(409)
  expect(response.headers.get('content-type')).toBe(PROBLEM_TYPE)
  expect(response.headers.get('x-trace')).toBe('t')
  expect(await response.json()).toEqual({
    type: 'conflict',
    title: 'Conflict',
    status: 409,
    detail: 'The document moved on.',
    rev: 'r1',
    problems: [{ path: '/a', ok: false, note: null }],
  })
})

test('the four standard members keep their types and their values whatever else is given', async () => {
  // @ts-expect-error an extension index signature does not loosen `title`
  problemResponse({ status: 409, type: 'conflict', title: 5, detail: 'x' })
  const response = problemResponse({
    status: 409,
    type: 'conflict',
    title: 'Conflict',
    detail: 'x',
    rev: 'r1',
  })
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({
    type: 'conflict',
    title: 'Conflict',
    status: 409,
    detail: 'x',
    rev: 'r1',
  })
})

test('a document with no extension answers the four members only', async () => {
  const response = problemResponse({
    status: 404,
    type: 'not_found',
    title: 'Not Found',
    detail: 'x',
  })
  expect(Object.keys((await response.json()) as object)).toEqual([
    'type',
    'title',
    'status',
    'detail',
  ])
})
