/**
 * In-memory fakes, one per port, so a test needs no mocking framework. Source: iris,
 * `server/src/ports/fakes.ts`.
 */
import type { Clock, Ids } from './clock.ts'
import type { Note, NoteStore } from './notes.ts'

export function memoryNotes(): NoteStore {
  const notes: Note[] = []
  return {
    async insert(note) {
      notes.push(note)
    },
    async find(id) {
      return notes.find((note) => note.id === id)
    },
    async list(limit) {
      return notes.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit)
    },
  }
}

/** Starts at `start` and moves only when a test calls `advance`. */
export function manualClock(start: string): Clock & { advance(ms: number): void } {
  let current = new Date(start).getTime()
  return {
    now: () => new Date(current),
    advance(ms) {
      current += ms
    },
  }
}

/** UUIDs that count up: `...-000000000001`, `...-000000000002`. */
export function sequentialIds(): Ids {
  let count = 0
  return {
    next: () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`,
  }
}
