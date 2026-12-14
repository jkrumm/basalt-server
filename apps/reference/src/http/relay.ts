/**
 * `POST /telemetry/:signal`: a browser's OTLP body, forwarded to the collector with the server's own credentials, so no
 * token reaches a page. The route, its size limit and its answers are the app's; the send is `createOtlpSender`'s.
 */
import { createOtlpSender, type OtlpSendResult } from 'basalt-server/telemetry'
import { Elysia, problem, t } from 'elysia'
import { Problem } from './problem.ts'

export type OtlpSender = ReturnType<typeof createOtlpSender>

/** The largest body a page may send, as received (compressed, where it is). */
export const RELAY_MAX_BODY_BYTES = 1024 * 1024
const RELAY_TIMEOUT_MS = 5_000
const RELAY_IN_FLIGHT = 8

/** A sender to the collector, or none when the app has no collector. */
export const relaySender = (
  endpoint: string | undefined,
  headers: Readonly<Record<string, string>>,
) =>
  endpoint === undefined
    ? undefined
    : createOtlpSender({
        endpoint,
        headers,
        timeoutMs: RELAY_TIMEOUT_MS,
        maxInFlight: RELAY_IN_FLIGHT,
        maxBodyBytes: RELAY_MAX_BODY_BYTES,
      })

const signals = t.Union([t.Literal('traces'), t.Literal('logs'), t.Literal('metrics')])

const accepted = t.Object({ outcome: t.Literal('accepted') })

type Refusal = {
  readonly status: 413 | 429 | 502 | 503 | 504
  readonly type: string
  readonly detail: string
}

/** What the page is told of a send that did not go through: a status and a fixed sentence, never the collector's. */
function refusal(result: Exclude<OtlpSendResult, { outcome: 'accepted' }>): Refusal {
  switch (result.outcome) {
    case 'too_large':
      return { status: 413, type: 'payload_too_large', detail: 'The telemetry body is too large.' }
    case 'busy':
      return { status: 429, type: 'relay_busy', detail: 'The relay is sending as much as it may.' }
    case 'disabled':
      return { status: 503, type: 'telemetry_disabled', detail: 'No collector is configured.' }
    case 'timeout':
      return {
        status: 504,
        type: 'collector_timeout',
        detail: 'The collector did not answer in time.',
      }
    default:
      return {
        status: 502,
        type: 'collector_unavailable',
        detail: 'The collector did not take the body.',
      }
  }
}

export function relayRoutes(sender: OtlpSender | undefined) {
  return new Elysia().post(
    '/telemetry/:signal',
    {
      // The bytes as they came: the sender takes them whole, and a body already compressed stays so.
      parse: async ({ request }) => request.arrayBuffer(),
      params: t.Object({ signal: signals }),
      response: {
        202: accepted,
        413: Problem,
        429: Problem,
        502: Problem,
        504: Problem,
        400: Problem,
        401: Problem,
        422: Problem,
        500: Problem,
        503: Problem,
      },
    },
    async ({ params, request, body, status }) => {
      // `parse` hands the body over as the bytes that came; Elysia types it as unknown.
      if (!(body instanceof ArrayBuffer))
        throw new TypeError('the relay body was not read as bytes')
      const contentType = request.headers.get('content-type') ?? ''
      const encoding = contentType.includes('json') ? 'json' : 'protobuf'
      const result: OtlpSendResult = sender
        ? await sender.send({
            signal: params.signal,
            encoding,
            body,
            contentEncoding: request.headers.get('content-encoding'),
          })
        : { outcome: 'disabled' }
      if (result.outcome === 'accepted') return status(202, { outcome: 'accepted' })
      const { status: code, type, detail } = refusal(result)
      return problem(code, { type, title: 'Telemetry not sent', detail })
    },
  )
}
