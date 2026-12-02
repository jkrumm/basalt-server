/**
 * A JSON body that may be absent: an empty body parses to `{}`, any other body must be JSON, and a body that is not
 * JSON answers 400. Not `undefined`: Elysia runs its own parser for the content type when a parser returns `undefined`,
 * which answers 400 on an empty `application/json` body.
 */
export async function optionalJson({ request }: { request: Request }): Promise<unknown> {
  const text = await request.text()
  return text === '' ? {} : (JSON.parse(text) as unknown)
}
