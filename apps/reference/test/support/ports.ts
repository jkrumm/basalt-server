/** The note ports on fakes, as the route and use case tests wire them. */
import { manualClock } from 'basalt-server/test'
import { createNoteFeed } from '../../src/app/note-feed.ts'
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
    feed: createNoteFeed(),
  }
}
