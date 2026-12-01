/** An RFC 9457 problem document, in the shape Elysia 2 gives its own. */
export function problem(
  status: number,
  code: string,
  title: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ type: code, code, title, status }), {
    status,
    headers: { ...headers, 'content-type': 'application/problem+json' },
  })
}
