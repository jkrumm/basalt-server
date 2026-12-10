/**
 * Parses a server's environment with any Standard Schema, such as zod 4.
 * The interface is declared here (standardschema.dev), so the package depends on no validator.
 */
type Issue = {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
}

type Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<Issue> }

type StandardSchema<Output> = {
  readonly '~standard': {
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>
  }
}

function line({ path = [], message }: Issue): string {
  const keys = path.map((segment) => String(typeof segment === 'object' ? segment.key : segment))
  return keys.length === 0 ? message : `${keys.join('.')}: ${message}`
}

/**
 * Throws one line that names every wrong variable by path and schema message. The input is never printed; a
 * message is printed as the schema wrote it, so keep values out of your own messages.
 * A variable set to the empty string counts as unset, so the schema's default applies.
 */
export function parseEnv<Output>(
  schema: StandardSchema<Output>,
  source: Readonly<Record<string, string | undefined>>,
): Output {
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const result = schema['~standard'].validate(set)
  if (result instanceof Promise) {
    // Its outcome is dropped: a rejection would otherwise end the process with a message of its own.
    result.catch(() => {})
    throw new Error('parseEnv takes a synchronous schema')
  }
  if (result.issues !== undefined) throw new Error(result.issues.map(line).join('; '))
  return result.value
}
