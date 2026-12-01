/**
 * New notes, told to whoever is listening in this process. A second replica would not see them: that
 * needs the database to carry the signal.
 */
import type { Note } from '../ports/notes.ts'

/** A listener this far behind is ended instead of held in memory. */
export const NOTE_FEED_BACKLOG = 100

export type NoteSubscription = {
  /** ends when the signal aborts, the feed closes or the listener falls behind */
  readonly notes: ReadableStream<Note>
  /** forgets the listener; its owner calls it when it stops reading */
  close(): void
}

export type NoteFeed = {
  publish(note: Note): void
  subscribe(signal: AbortSignal): NoteSubscription
  /** ends every subscription, and every later one at once */
  close(): void
  /** subscriptions not yet closed by their owner */
  subscribers(): number
}

type Listener = { push(note: Note): void; end(): void }

export function createNoteFeed(): NoteFeed {
  const listeners = new Set<Listener>()
  let closed = false

  return {
    publish(note) {
      for (const listener of listeners) listener.push(note)
    },
    subscribe(signal) {
      let ended = false
      // A reader that cancels has ended the stream itself: nothing may be written to it afterwards.
      const { readable, writable } = backlog(() => {
        ended = true
      })
      const end = () => {
        if (ended) return
        ended = true
        writable.close()
      }
      const listener: Listener = {
        push(note) {
          if (ended) return
          if ((writable.desiredSize ?? 0) <= 0) end()
          else writable.enqueue(note)
        },
        end,
      }
      listeners.add(listener)
      signal.addEventListener('abort', end, { once: true })
      if (closed || signal.aborted) end()
      return {
        notes: readable,
        close() {
          listeners.delete(listener)
          signal.removeEventListener('abort', end)
          end()
        },
      }
    },
    close() {
      closed = true
      for (const listener of listeners) listener.end()
    },
    subscribers: () => listeners.size,
  }
}

function backlog(cancelled: () => void) {
  let writable: ReadableStreamDefaultController<Note> | undefined
  const readable = new ReadableStream<Note>(
    {
      start(controller) {
        writable = controller
      },
      cancel: cancelled,
    },
    new CountQueuingStrategy({ highWaterMark: NOTE_FEED_BACKLOG }),
  )
  // `start` runs inside the constructor.
  if (!writable) throw new Error('no stream controller')
  return { readable, writable }
}
