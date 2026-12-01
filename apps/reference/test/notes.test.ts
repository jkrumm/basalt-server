import { expect, test } from 'bun:test'
import { createNote, getNote, listNotes, type NotePorts } from '../src/app/notes.ts'
import { manualClock, memoryNotes, sequentialIds } from '../src/ports/fakes.ts'

function ports() {
  const clock = manualClock('2026-03-01T10:00:00.000Z')
  const deps: NotePorts = { notes: memoryNotes(), clock, ids: sequentialIds() }
  return { deps, clock }
}

test('a note takes its id and its time from the ports', async () => {
  const { deps } = ports()
  const note = await createNote(deps, { body: 'first' })
  expect(note).toEqual({
    id: '00000000-0000-4000-8000-000000000001',
    body: 'first',
    createdAt: new Date('2026-03-01T10:00:00.000Z'),
  })
  expect(await getNote(deps, note.id)).toEqual(note)
})

test('the list is newest first', async () => {
  const { deps, clock } = ports()
  await createNote(deps, { body: 'older' })
  clock.advance(1000)
  await createNote(deps, { body: 'newer' })
  expect((await listNotes(deps)).map((note) => note.body)).toEqual(['newer', 'older'])
})

test('an unknown id is a typed error', async () => {
  const { deps } = ports()
  expect(await getNote(deps, crypto.randomUUID())).toEqual({ error: 'note_not_found' })
})
