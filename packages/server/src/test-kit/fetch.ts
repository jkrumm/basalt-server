export type RecordedCall = {
  readonly method: string
  readonly url: string
  /** the names in lower case */
  readonly headers: Readonly<Record<string, string>>
  /** the body as text, '' without one */
  readonly body: string
}

/**
 * A `fetch` to inject, which records every call and answers with what `handler` returns for it. No
 * socket is opened, and `globalThis.fetch` stays the platform's.
 */
export function recordingFetch(handler: (request: Request) => Response | Promise<Response>) {
  const calls: RecordedCall[] = []
  async function send(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init)
    calls.push({
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.clone().text(),
    })
    return handler(request)
  }
  // Bun's `typeof fetch` also has `preconnect`: with it the result fits every `fetch` parameter.
  return { fetch: Object.assign(send, { preconnect() {} }), calls }
}
