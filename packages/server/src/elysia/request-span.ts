/**
 * One SERVER span per request, named `{METHOD} {route template}` and never by the raw path. It records the method, the
 * route and the status code and nothing a client sent: no header, body, cookie, query string or path value. What
 * `attributes` adds is the server's own responsibility.
 *
 * `wrap` runs around the whole fetch handler, so a request the guard refuses and an unknown path get a span too (named
 * by the method alone: neither reaches routing). The route is only known after routing, so a global `onTransform`
 * adds it: `.use` this plugin before the routes and before any hook that answers in `onTransform`. `wrap` turns off
 * Bun's native static responses for the app.
 */
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api'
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

const headerGetter = {
  get: (headers: Headers, key: string) => headers.get(key) ?? undefined,
  keys: (headers: Headers) => [...headers.keys()],
}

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

export type RequestSpanOptions = {
  /** default: the global tracer of the SDK `startTelemetry` registered */
  readonly tracer?: Tracer
  /** Paths that get no span, each compared whole to the request's path: `/health`. */
  readonly ignorePaths?: readonly string[]
  /** `false`: the request gets no span, for a rule `ignorePaths` cannot say, such as a path prefix. */
  readonly shouldTrace?: (request: Request) => boolean
  /**
   * More attributes for the span, read once as it starts. Return values the server chose (a name out of a closed list),
   * never a header, query or path value as the client sent it.
   */
  readonly attributes?: (request: Request) => Attributes | undefined
}

export function requestSpan(options: RequestSpanOptions = {}) {
  const tracer = options.tracer ?? trace.getTracer('basalt-server')
  const ignored = new Set(options.ignorePaths)
  const traced = (request: Request) =>
    !(ignored.size > 0 && ignored.has(new URL(request.url).pathname)) &&
    (options.shouldTrace?.(request) ?? true)
  const open = new WeakMap<Request, { span: Span; method: string }>()
  return new Elysia()
    .wrap((handle) => (request: Request, ...rest: unknown[]) => {
      if (!traced(request)) return handle(request, ...rest)
      const method = METHODS.has(request.method) ? request.method : '_OTHER'
      // An inbound traceparent continues its trace; without a propagator the context stays the root.
      const parent = propagation.extract(ROOT_CONTEXT, request.headers, headerGetter)
      const span = tracer.startSpan(
        method === '_OTHER' ? 'HTTP' : method,
        {
          kind: SpanKind.SERVER,
          attributes: { ...options.attributes?.(request), 'http.request.method': method },
        },
        parent,
      )
      const active = trace.setSpan(parent, span)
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
