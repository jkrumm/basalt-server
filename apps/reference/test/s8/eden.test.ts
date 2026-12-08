/**
 * A same-repo TypeScript caller: Eden infers every call from the app's type, so `tsc` is half of this
 * test. Eden is imported in tests only.
 */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { expect, test } from 'bun:test'
import { treaty } from '@elysia/eden'
import { createApp, type App } from '../../src/s8/app.ts'
import { ManagedRuntime, Layer } from 'effect'
import { Notes } from '../../src/s8/services.ts'
import { createNote } from '../../src/app/notes.ts'
import { fakeNotePorts } from '../support/ports.ts'

const token = 'a'.repeat(32)

function setup() {
  const notes = fakeNotePorts()
  const app = createApp(
    {
      health: createHealth('abc'),
      tokens: parseTokens(`ci:${token}`),
      notes,
      report: () => {},
    },
    ManagedRuntime.make(Layer.succeed(Notes, notes)),
  )
  const api = treaty<App>(app, { headers: { authorization: `Bearer ${token}` } })
  return { api, notes }
}

test('calls each route with the types of its schemas', async () => {
  const { api } = setup()

  const health = await api.health.get()
  const status: 'ok' | 'degraded' | undefined = health.data?.status
  expect([health.status, status]).toEqual([200, 'ok'])

  const created = await api.notes.post({ body: 'through Eden' })
  expect(created.status).toBe(201)
  if (!created.data) throw new Error('no note')
  const id: string = created.data.id

  const read = await api.notes({ id }).get()
  const body: string | undefined = read.data?.body
  expect(body).toBe('through Eden')

  const list = await api.notes.get()
  expect(list.data?.notes.map((note) => note.id)).toEqual([id])

  const spec = await api['openapi.json'].get()
  expect(spec.data?.['openapi']).toBe('3.1.2')

  const missing = await api.notes({ id: crypto.randomUUID() }).get()
  expect(missing.status).toBe(404)
  const detail: string | undefined =
    missing.error?.status === 404 ? missing.error.value.detail : undefined
  expect(detail).toBe('No note has this id.')
})

test('reads the stream as typed events', async () => {
  const { api, notes } = setup()
  const events = await api.notes.events.get()
  if (!events.data) throw new Error('no stream')
  const seen: string[] = []
  for await (const frame of events.data) {
    if (frame.event === 'ready') {
      await createNote(notes, { body: 'streamed' })
      continue
    }
    const body: string = frame.data.body
    seen.push(body)
    notes.feed.close()
  }
  expect(seen).toEqual(['streamed'])
})

test('a wrong body or path does not type-check, and is refused', async () => {
  const { api } = setup()

  // @ts-expect-error the body of a note is a string
  const wrongBody = await api.notes.post({ body: 1 })
  expect(wrongBody.status).toBe(422)

  // @ts-expect-error there is no such route
  const wrongPath = await api.nothing.get()
  expect(wrongPath.status).toBe(404)
})
