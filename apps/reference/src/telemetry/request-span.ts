/**
 * One SERVER span per request. Spike S1 prototype: it names no header, body, cookie, query or path value,
 * only the method, the route pattern and the status code.
 *
 * `wrap` runs around the whole fetch handler, so a request the guard refuses and an unknown path get a
 * span too. The route is only known after routing, so a global `onTransform` adds it: use this plugin
 * before the routes and before any hook that can answer in `onTransform`.
 */
import { context, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { Context, Span, Tracer } from '@opentelemetry/api'
import { Elysia } from 'elysia'

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

const end = (span: Span) => {
  if (span.isRecording()) span.end()
}

const fail = (span: Span) => {
  span.setStatus({ code: SpanStatusCode.ERROR })
  end(span)
}

const isStream = ({ headers }: Response) =>
  headers.get('transfer-encoding') === 'chunked' ||
  (headers.get('content-type')?.startsWith('text/event-stream') ?? false)

/** The same bytes; the span ends with the last one, a cancel or an error. */
function follow(body: ReadableStream<Uint8Array>, active: Context, span: Span) {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          // Read inside the request's context, so a generator's own spans keep their parent.
          const chunk = await context.with(active, () => reader.read())
          if (!chunk.done) return controller.enqueue(chunk.value)
          end(span)
          controller.close()
        } catch (error) {
          fail(span)
          controller.error(error)
        }
      },
      cancel(reason) {
        end(span)
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}

export function requestSpan(tracer: Tracer) {
  const open = new WeakMap<Request, { span: Span; method: string }>()
  return new Elysia()
    .wrap((handle) => (request: Request, ...rest: unknown[]) => {
      const method = METHODS.has(request.method) ? request.method : '_OTHER'
      const span = tracer.startSpan(
        method === '_OTHER' ? 'HTTP' : method,
        { kind: SpanKind.SERVER, attributes: { 'http.request.method': method } },
        ROOT_CONTEXT,
      )
      const active = trace.setSpan(ROOT_CONTEXT, span)
      open.set(request, { span, method })
      // A client that goes away ends the span, whatever the handler still does.
      request.signal.addEventListener('abort', () => end(span), { once: true })

      const answer = (response: Response) => {
        if (!span.isRecording()) return response
        span.setAttribute('http.response.status_code', response.status)
        if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
        if (response.body && isStream(response)) {
          return new Response(follow(response.body, active, span), response)
        }
        end(span)
        return response
      }
      const refuse = (error: unknown): never => {
        fail(span)
        throw error
      }
      try {
        const result = context.with(active, () => handle(request, ...rest))
        return result instanceof Promise ? result.then(answer, refuse) : answer(result)
      } catch (error) {
        return refuse(error)
      }
    })
    .onTransform('global', ({ request, route, path }) => {
      const entry = open.get(request)
      if (!entry) return
      // `route` is the pattern of a dynamic route; a static route's path is its own pattern.
      const pattern = route ?? path
      entry.span.updateName(`${entry.method} ${pattern}`)
      entry.span.setAttribute('http.route', pattern)
    })
}
