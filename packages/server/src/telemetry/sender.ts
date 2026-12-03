export type OtlpSenderOptions = {
  /** OTLP base URL, without `/v1/...`. Empty or absent disables sending. */
  readonly endpoint?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly timeoutMs: number
  readonly maxInFlight: number
}

export type OtlpSendResult =
  | { outcome: 'accepted' | 'disabled' | 'busy' }
  /** `error` is the caught fetch error's message, so a caller can log the cause. */
  | { outcome: 'timeout' | 'unreachable'; error: string }
  | { outcome: 'refused'; status: number }

type OtlpBatch = {
  signal: 'traces' | 'logs' | 'metrics'
} & ({ encoding: 'json'; body: string } | { encoding: 'protobuf'; body: ArrayBuffer })

/** Sends already encoded records without re-recording them in the SDK. No queue, redirects or retries. */
export function createOtlpSender(options: OtlpSenderOptions) {
  const { maxInFlight, timeoutMs } = options
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new RangeError('maxInFlight must be a positive safe integer')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be a positive 32-bit integer')
  }
  const endpoint = options.endpoint?.replace(/\/+$/, '')
  const configuredHeaders = { ...options.headers }
  let inFlight = 0

  return {
    async send(batch: OtlpBatch): Promise<OtlpSendResult> {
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
        const response = await fetch(`${endpoint}/v1/${batch.signal}`, {
          method: 'POST',
          redirect: 'manual',
          headers,
          body: batch.body,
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
