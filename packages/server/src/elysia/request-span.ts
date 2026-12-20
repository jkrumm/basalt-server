/**
 * One SERVER span per request, named `{METHOD} {route template}` and never by the raw path. It records the method, the
 * route and the status code and nothing a client sent: no header, body, cookie, query string or path value. What
 * `attributes` adds is the server's own responsibility.
 *
 * `wrap` runs around the whole fetch handler, so a request the guard refuses and an unknown path get a span too, as
 * neither reaches routing. An unknown path is named by the method alone (a 404 or 405 without `http.route`, which the
 * semantic conventions and vps's `route-name` rule accept). A guard's 401 or 403 from `onRequest` is named
 * `{METHOD} /*` with `http.route` `/*`: a fixed name the server chose, never the path, because that rule takes a bare
 * method for a 404 or 405 only. The route is otherwise only known after routing, so a global `onTransform`
 * adds it, and a global `onError` for a body that does not parse or has a content type no parser reads (415), which
 * never gets that far: `.use` this plugin before the routes and before any hook that answers in `onTransform` or
 * `onError`. `wrap` turns off Bun's native static responses for the app.
 *
 * A 5xx adds `error.type`: the class name of a thrown error (`_OTHER` for a value that is no `Error`, never its message
 * or stack), else the status code as a string. A streamed response's span carries
 * `basalt.http.stream`: it lasts as long as the stream.
 */
import {
  context,
  createContextKey,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api'
import { Elysia, ElysiaStatus, ParseError, type AnyElysia } from 'elysia'

// The key `suppressTracing` of `@opentelemetry/core` sets (`Symbol.for`, so the same key): built here because core is an
// optional peer and this module loads without it. A tracer reads it, and starts a non-recording span.
const SUPPRESS_TRACING = createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING')

const REFUSED_ROUTE = '/*'

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

const end = (span: Span) => {
  if (span.isRecording()) span.end()
}

const errorType = (error: unknown) => (error instanceof Error ? error.constructor.name : '_OTHER')

type Entry = {
  readonly span: Span
  readonly method: string
  readonly templateOf: (method: string, path: string) => string | undefined
  thrown?: string
  routed?: true
}

/**
 * The registered template a request's path is, if it is one. For an error that carries no `route` and may come from
 * before routing: what this returns was written by the server, never by a stranger. A trailing slash matches too.
 */
function templatesOf(app: AnyElysia) {
  let known: Set<string> | undefined
  return (method: string, path: string) => {
    // Read on first use: `routes` composes every route's hooks, and in production on every read.
    const all = (known ??= new Set(app.routes.map((route) => `${route.method} ${route.path}`)))
    return [path, path.replace(/(?<=.)\/$/, '')].find(
      (candidate) => all.has(`${method} ${candidate}`) || all.has(`* ${candidate}`),
    )
  }
}

const nameByRoute = (entry: Entry, route: string) => {
  const { span, method } = entry
  entry.routed = true
  span.updateName(`${method} ${route}`)
  span.setAttribute('http.route', route)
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
   * `true`: an inbound `traceparent` marked unsampled (flags `00`) does not drop this server's spans; its trace id and
   * parent still apply. For a door where any caller may send the header. Default `false`: the caller decides.
   */
  readonly ignoreRemoteUnsampled?: boolean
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
  const open = new WeakMap<Request, Entry>()
  const parentOf = (headers: Headers) => {
    // An inbound traceparent continues its trace; without a propagator the context stays the root.
    const inbound = propagation.extract(ROOT_CONTEXT, headers, headerGetter)
    const caller = options.ignoreRemoteUnsampled ? trace.getSpanContext(inbound) : undefined
    if (!caller) return inbound
    // The provider's sampler follows the parent's flag, for this span and for every child of it.
    const traceFlags = caller.traceFlags | TraceFlags.SAMPLED
    return trace.setSpanContext(inbound, { ...caller, traceFlags })
  }
  return new Elysia()
    .wrap((handle, app) => {
      const templateOf = templatesOf(app)
      return (request: Request, ...rest: unknown[]) => {
        // An ignored request has no span, and nothing it starts becomes a root trace of its own.
        if (!traced(request)) {
          return context.with(context.active().setValue(SUPPRESS_TRACING, true), () =>
            handle(request, ...rest),
          )
        }
        const method = METHODS.has(request.method) ? request.method : '_OTHER'
        const parent = parentOf(request.headers)
        const span = tracer.startSpan(
          method === '_OTHER' ? 'HTTP' : method,
          {
            kind: SpanKind.SERVER,
            attributes: { ...options.attributes?.(request), 'http.request.method': method },
          },
          parent,
        )
        const active = trace.setSpan(parent, span)
        const entry: Entry = { span, method, templateOf }
        open.set(request, entry)
        // A client that goes away ends the span, whatever the handler still does.
        request.signal.addEventListener('abort', () => end(span), { once: true })

        const answer = (response: Response) => {
          if (!span.isRecording()) return response
          span.setAttribute('http.response.status_code', response.status)
          // Answered before routing by a guard: a fixed name, as a bare method is for a 404 or 405 only.
          if (!entry.routed && (response.status === 401 || response.status === 403)) {
            nameByRoute(entry, REFUSED_ROUTE)
          }
          if (response.status >= 500) {
            span.setStatus({ code: SpanStatusCode.ERROR })
            span.setAttribute('error.type', entry.thrown ?? String(response.status))
          }
          if (response.body && isStream(response)) {
            span.setAttribute('basalt.http.stream', true)
            return new Response(follow(response.body, active, span), response)
          }
          end(span)
          return response
        }
        const refuse = (error: unknown): never => {
          span.setAttribute('error.type', errorType(error))
          fail(span)
          throw error
        }
        try {
          const result = context.with(active, () => handle(request, ...rest))
          return result instanceof Promise ? result.then(answer, refuse) : answer(result)
        } catch (error) {
          return refuse(error)
        }
      }
    })
    .onTransform('global', ({ request, route, path }) => {
      const entry = open.get(request)
      if (!entry) return
      // `route` is the pattern of a dynamic route; a static route's path is its own pattern.
      nameByRoute(entry, route ?? path)
    })
    .onError('global', ({ request, error, route, path }) => {
      const entry = open.get(request)
      if (!entry) return
      entry.thrown = errorType(error)
      // `bodyUsed`: a parser ran, so routing did and `path` is the route's own, not whatever a stranger asked for.
      if (error instanceof ParseError && request.bodyUsed) nameByRoute(entry, route ?? path)
      // Elysia's own 415 is thrown before any parser, and looks like a `status(415)` a hook threw before routing.
      else if (error instanceof ElysiaStatus && error.status === 415) {
        const template = route ?? entry.templateOf(request.method, path)
        if (template !== undefined) nameByRoute(entry, template)
      }
    })
}
