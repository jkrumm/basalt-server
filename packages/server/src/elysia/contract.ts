/**
 * The contract check: the app's OpenAPI document, built in process, against the committed file. It is a check,
 * not a plugin: nothing here is mounted. A server builds its app on fakes (no port, no database), calls
 * `checkContract` from a plain `bun test` and from one command that passes `write: true`.
 *
 * The generator is `@elysia/openapi`'s, loaded when the check runs: a server that never calls it needs no copy, at
 * runtime, in its typecheck or in its bundle.
 */
import type { AnyElysia } from 'elysia'
import { PROBLEM_TYPE } from './problem.ts'

export type ContractOptions = {
  /** the app on fakes; routes with `detail: { hide: true }` are left out of the document and the check */
  readonly app: AnyElysia
  /** the committed document */
  readonly file: string
  /** rewrite the file instead of comparing; refused while a route breaks a rule below */
  readonly write?: boolean
  readonly title: string
  readonly version: string
  /** `'bearer'` (default) declares a bearer scheme on every route; `'none'` leaves `security` and `securitySchemes` out. */
  readonly auth?: 'bearer' | 'none'
  /** Answers whose schema `title` is not JSON: `{ NoteEvent: 'text/event-stream' }`. `Problem` is known. */
  readonly contentTypes?: Readonly<Record<string, string>>
  /** Non-2xx answers that are no problem document, as `'GET /health 503'` (the document's path template). */
  readonly nonProblem?: readonly string[]
}

type Content = Record<string, { schema?: { title?: string } }>
type Operation = { responses: Record<string, { content?: Content }> }

const isOperation = (value: unknown): value is Operation =>
  typeof value === 'object' && value !== null && 'responses' in value

/** Every answer's content type, by its schema's title: the generator calls them all `application/json`. */
function withContentTypes(operation: Operation, types: Readonly<Record<string, string>>): void {
  for (const response of Object.values(operation.responses)) {
    const json = response.content?.['application/json']
    const type = types[json?.schema?.title ?? '']
    if (json && type) response.content = { [type]: json }
  }
}

/**
 * The peer is optional and a server compiles and bundles this file. The literal stays, so a bundler takes the plugin
 * where it is installed; the `try` keeps a bundle without it from failing to resolve.
 */
async function loadGenerator() {
  try {
    // Without the plugin the import must not be a type error either. Not `ts-expect-error`, which fails where the
    // plugin is installed.
    // oxlint-disable-next-line typescript/ban-ts-comment
    // @ts-ignore
    return await import('@elysia/openapi')
  } catch (cause) {
    throw new Error(
      'the OpenAPI document needs @elysia/openapi and it did not load: is it installed?',
      { cause },
    )
  }
}

/** The document of `app`; the same bytes on every build. */
export async function openApiDocument(
  app: AnyElysia,
  options: Pick<ContractOptions, 'title' | 'version' | 'contentTypes' | 'auth'>,
) {
  const { toOpenAPISchema } = await loadGenerator()
  const { paths, components } = toOpenAPISchema(app)
  const types = { Problem: PROBLEM_TYPE, ...options.contentTypes }
  for (const path of Object.values(paths)) {
    for (const operation of Object.values(path ?? {})) {
      if (isOperation(operation)) withContentTypes(operation, types)
    }
  }
  const info = { title: options.title, version: options.version }
  if (options.auth === 'none') return { openapi: '3.1.2', info, paths, components }
  return {
    openapi: '3.1.2',
    info,
    security: [{ bearer: [] }],
    paths,
    components: {
      ...components,
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    },
  }
}

const serialize = async (options: ContractOptions) =>
  `${JSON.stringify(await openApiDocument(options.app, options), null, 2)}\n`

/** A route's response schemas by status: a bare schema is the answer to 200. */
function statuses(response: unknown): string[] {
  if (typeof response !== 'object' || response === null) return []
  const keys = Object.keys(response)
  return keys.length > 0 && keys.every((key) => /^\d{3}$/.test(key)) ? keys : ['200']
}

function routeProblems(options: ContractOptions): string[] {
  const found: string[] = []
  for (const route of options.app.routes) {
    // A route declared with no options has no hooks at all.
    const hooks:
      | { detail?: { hide?: unknown; responses?: object }; response?: unknown }
      | undefined = route.hooks
    if (hooks?.detail?.hide) continue
    // The generator overwrites `detail.responses` where there is a response map, so it declares only without one.
    const declared =
      hooks?.response === undefined
        ? Object.keys(hooks?.detail?.responses ?? {})
        : statuses(hooks.response)
    if (!declared.some((status) => status.startsWith('2'))) {
      found.push(`${route.method} ${route.path}: no response schema for a 2xx answer`)
    }
  }
  return found
}

function answerProblems(
  document: Awaited<ReturnType<typeof openApiDocument>>,
  allowed: Set<string>,
) {
  const found: string[] = []
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(methods ?? {})) {
      if (!isOperation(operation)) continue
      for (const [status, { content }] of Object.entries(operation.responses)) {
        if (status.startsWith('2')) continue
        const route = `${method.toUpperCase()} ${path} ${status}`
        const types = Object.keys(content ?? {})
        if (allowed.has(route) || (types.length === 1 && types[0] === PROBLEM_TYPE)) continue
        found.push(
          `${route}: an error answer is a problem document (${PROBLEM_TYPE}), not ${types.join(', ') || 'empty'}`,
        )
      }
    }
  }
  return found
}

/**
 * What is wrong, in order, or an empty list. Fails on a route that declares no 2xx answer (a response schema, or
 * `detail.responses` on a route with no response map), on a non-2xx answer that is no problem document, on two
 * builds of one run that differ, and (unless `write`) on a byte difference with the committed file.
 */
export async function checkContract(options: ContractOptions): Promise<string[]> {
  const built = await serialize(options)
  const found = [
    ...routeProblems(options),
    ...answerProblems(JSON.parse(built), new Set(options.nonProblem)),
  ]
  if ((await serialize(options)) !== built) found.push('two builds of one run differ')
  if (found.length > 0) return found
  const target = Bun.file(options.file)
  if (options.write) {
    await target.write(built)
    return []
  }
  const committed = (await target.exists())
    ? Buffer.from(await target.arrayBuffer())
    : Buffer.alloc(0)
  const wanted = Buffer.from(built)
  if (committed.equals(wanted)) return []
  let byte = 0
  while (byte < wanted.length && committed[byte] === wanted[byte]) byte += 1
  return [`${options.file} differs from the routes at byte ${byte}: rewrite it and commit it`]
}
