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
  | { outcome: 'accepted' | 'disabled' | 'busy' | 'too_large' }
  /** `error` is the caught fetch error's message, so a caller can log the cause. */
  | { outcome: 'timeout' | 'unreachable'; error: string }
  | { outcome: 'refused'; status: number }

type OtlpBytes = ArrayBuffer | Uint8Array<ArrayBuffer>

type OtlpBatch = {
  signal: 'traces' | 'logs' | 'metrics'
  /** The `content-encoding` of a body that is already compressed, such as `gzip`. */
  contentEncoding?: string | null | undefined
} & ({ encoding: 'json'; body: string | OtlpBytes } | { encoding: 'protobuf'; body: OtlpBytes })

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
        // HTTP acceptance says nothing about record-level partial success.
        if (response.body) await Promise.allSettled([response.body.cancel()])
        return response.ok
          ? { outcome: 'accepted' }
          : { outcome: 'refused', status: response.status }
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
