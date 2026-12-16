export type OtlpSenderOptions = {
  /** OTLP base URL, without `/v1/...`. Empty or absent disables sending. */
  readonly endpoint?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly timeoutMs: number
  readonly maxInFlight: number
  /** The largest body `send` takes, in bytes as sent (compressed, where the body is). Absent: no cap. */
  readonly maxBodyBytes?: number | undefined
}

export type OtlpSendResult =
  | { outcome: 'disabled' | 'busy' | 'too_large' }
  /**
   * HTTP 2xx. `rejected` and `rejectedMessage` are there only where the collector's response reports a partial
   * success: the records it refused, and its message cut at 200 characters.
   */
  | { outcome: 'accepted'; rejected?: number; rejectedMessage?: string }
  /** `error` is the caught fetch error's message, so a caller can log the cause. */
  | { outcome: 'timeout' | 'unreachable'; error: string }
  | { outcome: 'refused'; status: number }

type OtlpBytes = ArrayBuffer | Uint8Array<ArrayBuffer>

type OtlpBatch = {
  signal: 'traces' | 'logs' | 'metrics'
  /** The `content-encoding` of a body that is already compressed, such as `gzip`. */
  contentEncoding?: string | null | undefined
} & ({ encoding: 'json'; body: string | OtlpBytes } | { encoding: 'protobuf'; body: OtlpBytes })

/** The most of a 2xx response the sender reads for a partial success. */
const RESPONSE_LIMIT = 64 * 1024
const MESSAGE_LIMIT = 200
const REJECTED_KEY = {
  traces: 'rejectedSpans',
  logs: 'rejectedLogRecords',
  metrics: 'rejectedDataPoints',
} as const

type PartialSuccess = { rejected: number; message: string }
type Field = { number: number; varint?: number; bytes?: Uint8Array }

async function readLimited(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let length = 0
  while (length < RESPONSE_LIMIT) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    length += value.byteLength
  }
  await Promise.allSettled([reader.cancel()])
  const bytes = new Uint8Array(Math.min(length, RESPONSE_LIMIT))
  let offset = 0
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.byteLength - offset)
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return bytes
}

function count(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0
    ? number
    : undefined
}

function fromJson(text: string, signal: OtlpBatch['signal']): PartialSuccess | undefined {
  const parsed: unknown = JSON.parse(text)
  const partial =
    typeof parsed === 'object' && parsed !== null
      ? Reflect.get(parsed, 'partialSuccess')
      : undefined
  if (typeof partial !== 'object' || partial === null) return undefined
  const message = Reflect.get(partial, 'errorMessage')
  return {
    rejected: count(Reflect.get(partial, REJECTED_KEY[signal])) ?? 0,
    message: typeof message === 'string' ? message : '',
  }
}

/** The fields of one protobuf message, or undefined where it is cut short or uses a wire type this reader skips nothing of. */
function protobufFields(bytes: Uint8Array): Field[] | undefined {
  const fields: Field[] = []
  let position = 0
  const varint = (): number | undefined => {
    let value = 0
    for (let index = 0; index < 10; index++) {
      const byte = bytes[position++]
      if (byte === undefined) return undefined
      value += (byte & 0x7f) * 2 ** (7 * index)
      if (byte < 0x80) return value
    }
    return undefined
  }
  while (position < bytes.byteLength) {
    const tag = varint()
    if (tag === undefined) return undefined
    const number = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) {
      const value = varint()
      if (value === undefined) return undefined
      fields.push({ number, varint: value })
    } else if (wire === 2) {
      const size = varint()
      if (size === undefined || position + size > bytes.byteLength) return undefined
      fields.push({ number, bytes: bytes.subarray(position, position + size) })
      position += size
    } else if (wire === 1 || wire === 5) {
      position += wire === 1 ? 8 : 4
      if (position > bytes.byteLength) return undefined
    } else {
      return undefined
    }
  }
  return fields
}

/** An Export*ServiceResponse: field 1 is the partial success, whose field 1 is the rejected count and field 2 the message. */
function fromProtobuf(bytes: Uint8Array): PartialSuccess | undefined {
  const partial = protobufFields(bytes)?.find((field) => field.number === 1 && field.bytes)?.bytes
  const inner = partial && protobufFields(partial)
  if (!inner) return undefined
  const message = inner.find((field) => field.number === 2 && field.bytes)?.bytes
  return {
    rejected: inner.find((field) => field.number === 1 && field.varint !== undefined)?.varint ?? 0,
    message: message ? new TextDecoder().decode(message) : '',
  }
}

/** What a 2xx response says about records the collector refused. A body that does not decode says nothing. */
async function partialSuccess(
  response: Response,
  signal: OtlpBatch['signal'],
): Promise<PartialSuccess | undefined> {
  try {
    const bytes = await readLimited(response)
    if (bytes.byteLength === 0) return undefined
    return response.headers.get('content-type')?.toLowerCase().includes('application/json')
      ? fromJson(new TextDecoder().decode(bytes), signal)
      : fromProtobuf(bytes)
  } catch {
    return undefined
  }
}

/**
 * Sends already encoded records without re-recording them in the SDK. No queue, redirects or retries. A request
 * carries the configured headers, `content-type` and `content-encoding`: nothing of the client a body came from.
 */
export function createOtlpSender(options: OtlpSenderOptions) {
  const { maxBodyBytes, maxInFlight, timeoutMs } = options
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new RangeError('maxInFlight must be a positive safe integer')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be a positive 32-bit integer')
  }
  if (maxBodyBytes !== undefined && (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1)) {
    throw new RangeError('maxBodyBytes must be a positive safe integer')
  }
  const endpoint = options.endpoint?.replace(/\/+$/, '')
  const configuredHeaders = { ...options.headers }
  let inFlight = 0

  return {
    async send(batch: OtlpBatch): Promise<OtlpSendResult> {
      const { body } = batch
      const bytes = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength
      if (maxBodyBytes !== undefined && bytes > maxBodyBytes) return { outcome: 'too_large' }
      if (!endpoint) return { outcome: 'disabled' }
      if (inFlight >= maxInFlight) return { outcome: 'busy' }
      inFlight++
      const signal = AbortSignal.timeout(timeoutMs)
      try {
        const headers = new Headers(configuredHeaders)
        headers.set(
          'content-type',
          batch.encoding === 'json' ? 'application/json' : 'application/x-protobuf',
        )
        if (batch.contentEncoding) headers.set('content-encoding', batch.contentEncoding)
        const response = await fetch(`${endpoint}/v1/${batch.signal}`, {
          method: 'POST',
          redirect: 'manual',
          headers,
          body,
          signal,
        })
        if (!response.ok) {
          if (response.body) await Promise.allSettled([response.body.cancel()])
          return { outcome: 'refused', status: response.status }
        }
        // HTTP acceptance says nothing about record-level partial success: the body does.
        const partial = await partialSuccess(response, batch.signal)
        return partial && (partial.rejected > 0 || partial.message !== '')
          ? {
              outcome: 'accepted',
              rejected: partial.rejected,
              rejectedMessage: Array.from(partial.message).slice(0, MESSAGE_LIMIT).join(''),
            }
          : { outcome: 'accepted' }
      } catch (error) {
        return {
          outcome: signal.aborted ? 'timeout' : 'unreachable',
          error: error instanceof Error ? error.message : String(error),
        }
      } finally {
        inFlight--
      }
    },
  }
}
