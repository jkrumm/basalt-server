/** The one error body: an RFC 9457 problem document, `{type, title, status, detail}`, the shape Elysia 2 gives its own. */
import { t, ValidationError } from 'elysia'

export const PROBLEM_TYPE = 'application/problem+json'

/** A route's response schema for an error status. The title tells the contract check which content type it is. */
export const Problem = t.Object(
  { type: t.String(), title: t.String(), status: t.Integer(), detail: t.String() },
  { title: 'Problem' },
)

/** What JSON.stringify answers as itself. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined }

/**
 * The four members every problem carries, and any RFC 9457 extension member beside them (`rev`, `problems`): a
 * JSON value under its own name. The four names always win, whatever an extension says.
 */
export type ProblemDocument = {
  readonly status: number
  /** a lower snake case code */
  readonly type: string
  readonly title: string
  readonly detail: string
  readonly [extension: string]: JsonValue | undefined
}

/**
 * The document, extension members included, as a bare `Response`, for a hook that runs before routing and for an error mapper. A handler
 * that answers inside a route returns `problem()` of `elysia` instead, so its schema and Eden see it.
 */
export function problemResponse(
  document: ProblemDocument,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const { status, type, title, detail, ...extensions } = document
  return new Response(JSON.stringify({ type, title, status, detail, ...extensions }), {
    status,
    headers: { ...headers, 'content-type': PROBLEM_TYPE },
  })
}

function statusOf(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('status' in error)) return 500
  return typeof error.status === 'number' ? error.status : 500
}

/** TanStack Form's name of a field: `lines[0].qty`. */
function fieldName(segments: readonly (string | number)[]): string {
  let name = ''
  for (const segment of segments) {
    if (/^\d+$/.test(String(segment))) name += `[${segment}]`
    else name += name === '' ? segment : `.${segment}`
  }
  return name
}

/** A JSON pointer (TypeBox) or a Standard Schema path, as its segments. */
function segmentsOf(issue: object): (string | number)[] {
  if ('instancePath' in issue && typeof issue.instancePath === 'string') {
    return issue.instancePath
      .split('/')
      .slice(1)
      .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
  }
  if (!('path' in issue) || !Array.isArray(issue.path)) return []
  return issue.path.map((part: unknown) => {
    const key = typeof part === 'object' && part !== null && 'key' in part ? part.key : part
    return typeof key === 'number' ? key : String(key)
  })
}

/** The properties a TypeBox `required` error misses; `undefined` for any other error. */
function missingOf(issue: object): string[] | undefined {
  if (!('keyword' in issue) || issue.keyword !== 'required' || !('params' in issue))
    return undefined
  const { params } = issue
  if (typeof params !== 'object' || params === null || !('requiredProperties' in params)) return []
  const names = params.requiredProperties
  return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
}

/**
 * Field name to that field's first message. Only paths and messages are read, never the sent value. A schema's own
 * `error` sentence is the one Elysia picks, for the field of the first error.
 */
function fieldErrorsOf(error: ValidationError): Record<string, string> | undefined {
  // Elysia 2 hides the errors under NODE_ENV=production unless this is set before their first read.
  error.allowUnsafeValidationDetails = true
  const custom = typeof error.customError === 'string' ? error.customError : undefined
  const fields = new Map<string, string>()
  for (const [index, issue] of error.errors.entries()) {
    if (typeof issue !== 'object' || issue === null) continue
    // Its path names a key the client made up.
    if ('keyword' in issue && issue.keyword === 'additionalProperties') continue
    const segments = segmentsOf(issue)
    const missing = missingOf(issue)
    const names = missing
      ? missing.map((property) => fieldName([...segments, property]))
      : [fieldName(segments)]
    const own = index === 0 && names.length === 1 ? custom : undefined
    const message = missing ? 'is required' : 'message' in issue ? String(issue.message) : ''
    for (const name of names) {
      if (name !== '' && !fields.has(name)) fields.set(name, own ?? message)
    }
  }
  return fields.size === 0 ? undefined : Object.fromEntries(fields)
}

/** What a client error is called, and what it says. A validation names the part, and the fields of a body. */
function clientError(error: unknown, status: number) {
  if (error instanceof ValidationError) {
    const detail = `The request ${error.type ?? 'input'} does not match its schema.`
    const fieldErrors = error.type === 'body' ? fieldErrorsOf(error) : undefined
    return { type: 'validation', title: 'Unprocessable Content', detail, fieldErrors }
  }
  if (status === 404) {
    return { type: 'not_found', title: 'Not Found', detail: 'No route serves this request.' }
  }
  return { type: 'bad_request', title: 'Bad Request', detail: 'The request could not be read.' }
}

/**
 * The `onError` of a server without Effect: `.onError(({ error }) => problemFromError(error, report))`. A server
 * error (a thrown value with no `status` is one) goes to `report`, and nothing of it reaches the body; any other
 * error is the client's and is not reported.
 */
export function problemFromError(error: unknown, report: (error: unknown) => void): Response {
  const status = statusOf(error)
  if (status >= 500) {
    report(error)
    return problemResponse({
      status: 500,
      type: 'internal_server_error',
      title: 'Internal Server Error',
      detail: 'The server could not complete the request.',
    })
  }
  return problemResponse({ status, ...clientError(error, status) })
}
