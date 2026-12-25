import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import { NOTE_CREATED_MESSAGE } from '../src/core/notes.ts'
import { DELIVERY_QUEUE } from '../src/core/outbox.ts'
import { Jobs } from '../src/services/jobs.ts'
import { createNote, getNote, listNotes, NoteNotFound } from '../src/services/notes.ts'
import { fakeServices, START } from './support/services.ts'

test('a note takes its id and its time from the services', async () => {
  const services = await fakeServices()
  const note = await services.run(createNote({ body: 'first' }))
  expect(note).toEqual({
    id: '00000000-0000-4000-8000-000000000001',
    body: 'first',
    createdAt: new Date(START),
  })
  expect(await services.run(getNote(note.id))).toEqual(note)
})

test('a note writes one outbox row and one delivery job, without its text', async () => {
  const services = await fakeServices()
  await services.run(createNote({ body: 'private words' }))
  const id = '00000000-0000-4000-8000-000000000002'
  expect(services.outbox.rows()).toEqual([
    {
      id,
      ...NOTE_CREATED_MESSAGE,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(START),
      deliveredAt: null,
    },
  ])
  expect(services.jobs.waiting()).toEqual([
    { queue: DELIVERY_QUEUE, data: { outboxId: id, attempt: 0 }, startAfter: 0 },
  ])
})

test('a failure after the note is written leaves no note, no row and no job', async () => {
  const services = await fakeServices()
  const failing = Effect.gen(function* () {
    const jobs = yield* Jobs
    return Jobs.of({
      ...jobs,
      enqueue: (...args) => Effect.andThen(jobs.enqueue(...args), Effect.die(new Error('forced'))),
    })
  })
  const program = Effect.provideServiceEffect(createNote({ body: 'lost' }), Jobs, failing)
  expect(await services.run(program).catch((error: unknown) => error)).toEqual(new Error('forced'))
  expect(await services.run(listNotes)).toEqual([])
  expect(services.outbox.rows()).toEqual([])
  expect(services.jobs.waiting()).toEqual([])
})

test('notes of one time are listed by id, the highest first, as the database orders them', async () => {
  const services = await fakeServices()
  const first = await services.run(createNote({ body: 'first' }))
  const second = await services.run(createNote({ body: 'second' }))
  expect(second.createdAt).toEqual(first.createdAt)
  expect(await services.run(listNotes)).toEqual([second, first])
})

test('the list is newest first', async () => {
  const services = await fakeServices()
  await services.run(createNote({ body: 'older' }))
  await services.advance(1000)
  await services.run(createNote({ body: 'newer' }))
  expect((await services.run(listNotes)).map((note) => note.body)).toEqual(['newer', 'older'])
})

test('an unknown id fails with a tagged error', async () => {
  const services = await fakeServices()
  const id = crypto.randomUUID()
  const exit = await services.runtime.runPromiseExit(getNote(id))
  expect(Exit.findErrorOption(exit)).toEqual(Option.some(new NoteNotFound({ id })))
})
