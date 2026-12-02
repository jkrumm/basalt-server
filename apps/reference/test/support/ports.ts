/** The note ports on fakes, as the route and use case tests wire them. */
import { createFeed } from 'basalt-server/elysia'
import { manualClock } from 'basalt-server/test'
import type { Note } from '../../src/ports/notes.ts'
import {
  memoryJobs,
  memoryNotes,
  memoryOutbox,
  memoryTransactions,
  sequentialIds,
} from '../../src/ports/fakes.ts'

export function fakeNotePorts() {
  const clock = manualClock('2026-03-01T10:00:00.000Z')
  return {
    notes: memoryNotes(),
    outbox: memoryOutbox(),
    transactions: memoryTransactions(),
    jobs: memoryJobs(clock),
    clock,
    ids: sequentialIds(),
    feed: createFeed<Note>(),
  }
}
