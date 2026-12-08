import { checkContract, createFeed, parseTokens, PROBLEM_TYPE } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { Layer, ManagedRuntime } from 'effect'
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { OPENAPI_INFO } from '../../src/http/openapi.ts'
import { createApp } from '../../src/s8/app.ts'
import { Notes } from '../../src/s8/services.ts'
import { fakeNotePorts } from '../support/ports.ts'

const token = 'a'.repeat(32)

function setup(notes = fakeNotePorts()) {
  const reported: unknown[] = []
  const runtime = ManagedRuntime.make(Layer.succeed(Notes, notes))
  const app = createApp(
    {
      health: createHealth('abc'),
      tokens: parseTokens(`ci:${token}`),
      notes,
      report: (error) => reported.push(error),
    },
    runtime,
  )
  const get = (path: string) =>
    app.handle(
      new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } }),
    )
  return { app, get, reported, runtime }
}

test('the committed openapi.json is what the Effect routes say', async () => {
  const file = fileURLToPath(new URL('../../openapi.json', import.meta.url))
  expect(await checkContract({ app: setup().app, ...OPENAPI_INFO, file, write: false })).toEqual([])
})

test('a tagged error is the same problem document as before', async () => {
  const response = await setup().get(`/notes/${crypto.randomUUID()}`)
  expect(response.status).toBe(404)
  expect(response.headers.get('content-type')).toBe(PROBLEM_TYPE)
  expect(await response.json()).toEqual({
    type: 'note_not_found',
    title: 'Not Found',
    status: 404,
    detail: 'No note has this id.',
  })
})

test('a defect is the app’s 500 and is reported with the original error', async () => {
  const notes = fakeNotePorts()
  const broken = new Error('broken store')
  const { get, reported } = setup({
    ...notes,
    notes: { ...notes.notes, list: () => Promise.reject(broken) },
  })
  const response = await get('/notes')
  expect(response.status).toBe(500)
  expect(response.headers.get('content-type')).toBe(PROBLEM_TYPE)
  expect(reported).toEqual([broken])
})

test('a request after the runtime is disposed is a reported 500', async () => {
  const { get, reported, runtime } = setup()
  await runtime.dispose()
  expect((await get('/notes')).status).toBe(500)
  expect(reported).toHaveLength(1)
})

// The one behaviour the routes gain: a request's abort interrupts its program, and the interrupt rejects.
test('an aborted request is reported as a failure', async () => {
  const notes = fakeNotePorts()
  const held = Promise.withResolvers<[]>()
  const { app, reported } = setup({
    ...notes,
    notes: { ...notes.notes, list: () => held.promise },
  })
  const client = new AbortController()
  const answer = app.handle(
    new Request('http://localhost/notes', {
      headers: { authorization: `Bearer ${token}` },
      signal: client.signal,
    }),
  )
  await Bun.sleep(10)
  client.abort()
  // Nobody reads the answer of an aborted request; what matters is what reaches `report`.
  await answer
  expect(reported.map(String)).toEqual(['Error: All fibers interrupted without error'])
  held.resolve([])
})
