import { t } from 'elysia'
import type { Static, TSchema } from 'typebox'

/**
 * A Server-Sent Events response from an async generator. What the servers that wrote frames by hand all do:
 * `text/event-stream` with `no-cache`, a comment line every so often so a quiet connection is not cut on the way,
 * a stop on the client's abort or cancel that runs the generator's `finally`, and no write after the close.
 */

export type SseFrame = {
  /** the event name; absent is a plain `message` */
  readonly event?: string
  /** a string goes out as it is, anything else as JSON */
  readonly data?: unknown
  readonly id?: string | number
  /** the reconnect delay a client takes, in ms */
  readonly retry?: number
}

export type SseOptions = {
  /** the request's signal: the stream ends when it aborts */
  readonly signal: AbortSignal
  /** a comment line after this long without a frame; default 5 s, 0 turns it off */
  readonly heartbeatMs?: number
  /** sent once, first: the reconnect delay a client takes, in ms */
  readonly retryMs?: number
}

/** Half of Bun's 10 s idle timeout, so a stream with one lost beat is still not quiet long enough to be closed. */
export const SSE_HEARTBEAT_MS = 5_000

const HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
} as const

const encoder = new TextEncoder()

function line(field: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new TypeError(`an SSE ${field} holds no line break`)
  return `${field}: ${value}\n`
}

/** One frame as text. Throws on a line break in `event` or `id`: that would end the frame early. */
export function encodeFrame(frame: SseFrame): string {
  let text = ''
  if (frame.id !== undefined) text += line('id', String(frame.id))
  if (frame.event !== undefined) text += line('event', frame.event)
  if (frame.retry !== undefined) text += line('retry', String(Math.trunc(frame.retry)))
  const data =
    frame.data === undefined
      ? ''
      : typeof frame.data === 'string'
        ? frame.data
        : JSON.stringify(frame.data)
  for (const part of data.split(/\r\n|\r|\n/)) text += `data: ${part}\n`
  return `${text}\n`
}

const HEARTBEAT = ': heartbeat\n\n'

/** Ends the generator; a finally block that throws is nobody's to hear. */
async function release(iterator: AsyncIterator<SseFrame>): Promise<void> {
  try {
    await iterator.return?.()
  } catch {
    // Nothing reads it any more.
  }
}

/**
 * `source` gets a signal that aborts when the request aborts, the reader cancels or the generator ends: hand it
 * to whatever the generator awaits (a subscription, a sleep). A generator parked at an `await` that ignores it
 * runs its `finally` only when that await settles.
 */
export function sseResponse(
  source: (signal: AbortSignal) => AsyncIterable<SseFrame>,
  options: SseOptions,
): Response {
  const { signal, heartbeatMs = SSE_HEARTBEAT_MS, retryMs } = options
  const stop = new AbortController()
  const iterator = source(stop.signal)[Symbol.asyncIterator]()
  let closed = false
  let pending: Promise<IteratorResult<SseFrame>> | undefined
  let output: ReadableStreamDefaultController<Uint8Array> | undefined

  function onAbort() {
    finish()
  }

  function finish(error?: unknown) {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', onAbort)
    stop.abort()
    // A generator parked at a yield runs its finally here; one at an await, when that settles.
    void release(iterator)
    try {
      if (error === undefined) output?.close()
      else output?.error(error)
    } catch {
      // Already closed by the reader's cancel.
    }
  }

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller
        if (signal.aborted) return finish()
        signal.addEventListener('abort', onAbort, { once: true })
        if (retryMs !== undefined) {
          controller.enqueue(encoder.encode(`retry: ${Math.trunc(retryMs)}\n\n`))
        }
      },
      async pull(controller) {
        if (closed) return
        pending ??= iterator.next()
        const beat = Promise.withResolvers<'beat'>()
        const timer =
          heartbeatMs > 0 ? setTimeout(() => beat.resolve('beat'), heartbeatMs) : undefined
        try {
          const result = await Promise.race([pending, beat.promise])
          if (closed) return
          if (result === 'beat') return controller.enqueue(encoder.encode(HEARTBEAT))
          pending = undefined
          if (result.done) return finish()
          controller.enqueue(encoder.encode(encodeFrame(result.value)))
        } catch (error) {
          pending = undefined
          finish(error)
        } finally {
          clearTimeout(timer)
        }
      },
      cancel() {
        finish()
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, { headers: HEADERS })
}

/**
 * The response schema of an `sseResponse` route: `frame` (the titled schema of one frame) typed as the stream it
 * describes. Elysia types a route by its response schema, so without this the client reads the answer as one frame.
 * The title is what `checkContract`'s `contentTypes` names as `text/event-stream`.
 */
export function sseSchema<T extends TSchema>(frame: T) {
  return t.Unsafe<AsyncGenerator<Static<T>>>(frame)
}
