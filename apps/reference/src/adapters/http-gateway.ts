/** The Gateway port over HTTP: a bearer token and the message id as the Idempotency-Key. */
import { errorLine } from 'basalt-server/lifecycle'
import type { Gateway } from '../ports/gateway.ts'

/** One request's limit: under the time a stop waits for a running job. */
const REQUEST_TIMEOUT_MS = 8000

export type HttpGatewayConfig = {
  /** the service's base URL; a message's path is appended to it */
  readonly url: string
  readonly token: string
  /** the platform's `fetch`, unless a test passes its own */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
}

export function httpGateway(config: HttpGatewayConfig): Gateway {
  const base = config.url.replace(/\/+$/, '')
  const send = config.fetch ?? fetch
  return {
    async post(message) {
      try {
        const response = await send(`${base}${message.path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.token}`,
            'content-type': 'application/json',
            'idempotency-key': message.id,
          },
          body: JSON.stringify(message.body),
          // A redirect is no delivery, and the token does not follow one.
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        await response.body?.cancel()
        return response.ok ? { ok: true } : { ok: false, reason: `status ${response.status}` }
      } catch (error) {
        return { ok: false, reason: errorLine(error) }
      }
    },
  }
}
