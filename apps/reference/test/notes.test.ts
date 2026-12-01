import { expect, test } from 'bun:test'
import { DELIVERY_QUEUE } from '../src/app/delivery.ts'
import { createNote, getNote, listNotes, NOTE_CREATED_MESSAGE } from '../src/app/notes.ts'
import { fakeNotePorts } from './support/ports.ts'

test('a note takes its id and its time from the ports', async () => {
  const ports = fakeNotePorts()
  const note = await createNote(ports, { body: 'first' })
  expect(note).toEqual({
    id: '00000000-0000-4000-8000-000000000001',
    body: 'first',
    createdAt: new Date('2026-03-01T10:00:00.000Z'),
  })
  expect(await getNote(ports, note.id)).toEqual(note)
})

test('a note writes one outbox row and one delivery job, without its text', async () => {
  const ports = fakeNotePorts()
  await createNote(ports, { body: 'private words' })
  const id = '00000000-0000-4000-8000-000000000002'
  expect(ports.outbox.rows()).toEqual([
    {
      id,
      ...NOTE_CREATED_MESSAGE,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date('2026-03-01T10:00:00.000Z'),
      deliveredAt: null,
    },
  ])
  expect(ports.jobs.waiting()).toEqual([
    { queue: DELIVERY_QUEUE, data: { outboxId: id, attempt: 0 }, startAfter: new Date(0) },
  ])
})

test('a failure after the note is written leaves no note, no row and no job', async () => {
  const ports = fakeNotePorts()
  const failing = {
    ...ports,
    jobs: {
      ...ports.jobs,
      enqueue: async (...args: Parameters<typeof ports.jobs.enqueue>) => {
        await ports.jobs.enqueue(...args)
        throw new Error('forced')
      },
    },
  }
  const failure = await createNote(failing, { body: 'lost' }).catch((error: unknown) => error)
  expect(failure).toEqual(new Error('forced'))
  expect(await listNotes(ports)).toEqual([])
  expect(ports.outbox.rows()).toEqual([])
  expect(ports.jobs.waiting()).toEqual([])
})

test('the list is newest first', async () => {
  const ports = fakeNotePorts()
  await createNote(ports, { body: 'older' })
  ports.clock.advance(1000)
  await createNote(ports, { body: 'newer' })
  expect((await listNotes(ports)).map((note) => note.body)).toEqual(['newer', 'older'])
})

test('an unknown id is a typed error', async () => {
  expect(await getNote(fakeNotePorts(), crypto.randomUUID())).toEqual({ error: 'note_not_found' })
})
