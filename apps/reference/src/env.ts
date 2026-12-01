/** The process's configuration, parsed once at boot from the environment object `index.ts` passes in. */
import { z } from 'zod'
import { parseTokens, type NamedToken } from './app/tokens.ts'

export type Env = {
  readonly port: number
  readonly host: string
  readonly appEnv: 'prod' | 'dev'
  /** `GIT_SHA`, what `/health` reports as the version */
  readonly version: string
  readonly databaseUrl: string
  readonly tokens: readonly NamedToken[]
}

const schema = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ENV: z.enum(['prod', 'dev']).default('dev'),
  GIT_SHA: z.string().default('unknown'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  API_TOKENS: z.string().transform((value, context) => {
    try {
      return parseTokens(value)
    } catch (error) {
      context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '' })
      return z.NEVER
    }
  }),
})

/** Throws one line that names every wrong variable and never quotes a value. */
export function parseEnv(source: Readonly<Record<string, string | undefined>>): Env {
  // A variable set to nothing counts as unset, so its default applies.
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const parsed = schema.safeParse(set)
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    )
  }
  const env = parsed.data
  return {
    port: env.PORT,
    host: env.HOST,
    appEnv: env.APP_ENV,
    version: env.GIT_SHA,
    databaseUrl: env.DATABASE_URL,
    tokens: env.API_TOKENS,
  }
}
