/** The process's configuration, parsed once at boot from the environment object `index.ts` passes in. */
import { z } from 'zod'
import { parseTokens, type NamedToken } from 'basalt-server/elysia'

export type Env = {
  readonly port: number
  readonly host: string
  readonly appEnv: 'prod' | 'dev'
  /** `GIT_SHA`, what `/health` reports as the version */
  readonly version: string
  readonly databaseUrl: string
  /** The machine's label in telemetry; empty leaves it unset */
  readonly hostLabel: string
  /** The OTLP base URL; absent sends no telemetry */
  readonly otlpEndpoint: string | undefined
  readonly otlpHeaders: Readonly<Record<string, string>>
  readonly tokens: readonly NamedToken[]
  /** sessions of the app's own pool */
  readonly databasePoolMax: number
  /** sessions of the job queue's pool */
  readonly jobsPoolMax: number
  /** where the outbox is delivered; without it no delivery job runs and the rows stay pending */
  readonly gateway?: { readonly url: string; readonly token: string }
  /** notes older than this are deleted once a night; without it every note is kept */
  readonly noteRetentionDays?: number
}

/** Both pools together stay well under a role's session limit, also with two processes (spike S7). */
const poolSize = z.coerce.number().int().min(1).max(50).default(2)

const variables = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ENV: z.enum(['prod', 'dev']).default('dev'),
  GIT_SHA: z.string().default('unknown'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  HOST_LABEL: z.string().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  // `name=value` pairs separated by commas, as the OpenTelemetry variable of this name is written.
  OTEL_EXPORTER_OTLP_HEADERS: z
    .string()
    .default('')
    .transform((value, context) => {
      const pairs = value.split(',').filter((pair) => pair.trim() !== '')
      const headers: Record<string, string> = {}
      for (const [index, pair] of pairs.entries()) {
        const at = pair.indexOf('=')
        const name = pair.slice(0, at).trim()
        if (at < 0 || name === '') {
          context.addIssue({ code: 'custom', message: `entry ${index + 1}: expected name=value` })
          return z.NEVER
        }
        try {
          // The variable's values are percent-encoded.
          headers[name] = decodeURIComponent(pair.slice(at + 1).trim())
        } catch {
          context.addIssue({
            code: 'custom',
            message: `entry ${index + 1}: the value is not percent-encoded`,
          })
          return z.NEVER
        }
      }
      return headers
    }),
  API_TOKENS: z.string().transform((value, context) => {
    try {
      return parseTokens(value)
    } catch (error) {
      context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '' })
      return z.NEVER
    }
  }),
  DATABASE_POOL_MAX: poolSize,
  JOBS_POOL_MAX: poolSize,
  EMAIL_GATEWAY_URL: z.url({ protocol: /^https?$/ }).optional(),
  EMAIL_GATEWAY_TOKEN: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
  NOTE_RETENTION_DAYS: z.coerce.number().int().min(1).max(36_500).optional(),
})

const schema = variables.refine(
  (env) => env.EMAIL_GATEWAY_URL === undefined || env.EMAIL_GATEWAY_TOKEN !== undefined,
  {
    path: ['EMAIL_GATEWAY_TOKEN'],
    message: 'required when EMAIL_GATEWAY_URL is set',
    // Also beside another wrong variable, which would otherwise leave it for the next boot.
    when: () => true,
  },
)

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
    hostLabel: env.HOST_LABEL,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otlpHeaders: env.OTEL_EXPORTER_OTLP_HEADERS,
    tokens: env.API_TOKENS,
    databasePoolMax: env.DATABASE_POOL_MAX,
    jobsPoolMax: env.JOBS_POOL_MAX,
    ...(env.NOTE_RETENTION_DAYS === undefined
      ? {}
      : { noteRetentionDays: env.NOTE_RETENTION_DAYS }),
    ...(env.EMAIL_GATEWAY_URL !== undefined && env.EMAIL_GATEWAY_TOKEN !== undefined
      ? { gateway: { url: env.EMAIL_GATEWAY_URL, token: env.EMAIL_GATEWAY_TOKEN } }
      : {}),
  }
}
