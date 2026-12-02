/**
 * A broadcast of items to whoever listens in this process: what an event stream reads. A second replica would
 * announce only its own items: that needs a shared store to carry the signal.
 */

/** A listener this far behind is ended instead of held in memory. */
export const FEED_BACKLOG = 100

export type FeedSubscription<T> = {
  /** ends when the signal aborts, the feed closes or the listener falls behind */
  readonly items: ReadableStream<T>
  /** forgets the listener; its owner calls it when it stops reading */
  close(): void
}

export type Feed<T> = {
  publish(item: T): void
  subscribe(signal: AbortSignal): FeedSubscription<T>
  /** ends every subscription, and every later one at once */
  close(): void
  /** subscriptions not yet closed by their owner */
  subscribers(): number
}

type Listener<T> = { push(item: T): void; end(): void }

export function createFeed<T>(): Feed<T> {
  const listeners = new Set<Listener<T>>()
  let closed = false

  return {
    publish(item) {
      for (const listener of listeners) listener.push(item)
    },
    subscribe(signal) {
      let ended = false
      // A reader that cancels has ended the stream itself: nothing may be written to it afterwards.
      const { readable, writable } = backlog<T>(() => {
        ended = true
      })
      const end = () => {
        if (ended) return
        ended = true
        writable.close()
      }
      const listener: Listener<T> = {
        push(item) {
          if (ended) return
          if ((writable.desiredSize ?? 0) <= 0) end()
          else writable.enqueue(item)
        },
        end,
      }
      listeners.add(listener)
      signal.addEventListener('abort', end, { once: true })
      if (closed || signal.aborted) end()
      return {
        items: readable,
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

function backlog<T>(cancelled: () => void) {
  let writable: ReadableStreamDefaultController<T> | undefined
  const readable = new ReadableStream<T>(
    {
      start(controller) {
        writable = controller
      },
      cancel: cancelled,
    },
    new CountQueuingStrategy({ highWaterMark: FEED_BACKLOG }),
  )
  // `start` runs inside the constructor.
  if (!writable) throw new Error('no stream controller')
  return { readable, writable }
}
