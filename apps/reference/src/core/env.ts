/** The process's configuration, parsed once at boot from the environment object `index.ts` passes in. */
import { z } from 'zod'
import { withLibpqDefaults } from 'basalt-server/effect/libpq'
import { parseTokens, type NamedToken } from 'basalt-server/tokens'
import { parseEnv as parseVariables } from 'basalt-server/env'
import { parseOtlpHeaders } from 'basalt-server/telemetry'

export type Env = {
  readonly port: number
  readonly host: string
  readonly appEnv: 'prod' | 'dev'
  /** `GIT_SHA`, what `/health` reports as the version */
  readonly version: string
  /** `DATABASE_URL` with what it leaves out taken from `PGHOST`, `PGPORT` and `PGUSER`, as libpq does */
  readonly databaseUrl: string
  /** The machine's label in telemetry; empty leaves it unset */
  readonly hostLabel: string
  /** The OTLP base URL; absent sends no telemetry */
  readonly otlpEndpoint: string | undefined
  readonly otlpHeaders: Readonly<Record<string, string>>
  readonly tokens: readonly NamedToken[]
  /** `SESSION_SECRET`, the secret of the `session` cookie's signature; absent, no cookie admits */
  readonly sessionSecret: string | undefined
  /** sessions of the app's own pool */
  readonly databasePoolMax: number
  /** sessions of the job queue's pool */
  readonly jobsPoolMax: number
  /** where the outbox is delivered; without it no delivery job runs and the rows stay pending */
  readonly gateway?: { readonly url: string; readonly token: string }
  /** notes older than this are deleted once a night; without it every note is kept */
  readonly noteRetentionDays?: number
  /** the summary service the routes ask; without it they answer 503 */
  readonly summary?: { readonly url: string; readonly token: string }
}

/** Both pools and the health probe's one session stay well under a role's session limit, also with two processes (spike S7). */
const poolSize = z.coerce.number().int().min(1).max(50).default(2)

const variables = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ENV: z.enum(['prod', 'dev']).default('dev'),
  GIT_SHA: z.string().default('unknown'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  HOST_LABEL: z.string().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z
    .string()
    .default('')
    .transform((value, context) => {
      try {
        return parseOtlpHeaders(value)
      } catch (error) {
        context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '' })
        return z.NEVER
      }
    }),
  API_TOKENS: z.string().transform((value, context) => {
    try {
      return parseTokens(value)
    } catch (error) {
      context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '' })
      return z.NEVER
    }
  }),
  SESSION_SECRET: z.string().min(32).regex(/^\S+$/, 'must not contain whitespace').optional(),
  DATABASE_POOL_MAX: poolSize,
  JOBS_POOL_MAX: poolSize,
  EMAIL_GATEWAY_URL: z.url({ protocol: /^https?$/ }).optional(),
  EMAIL_GATEWAY_TOKEN: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
  SUMMARY_URL: z.url({ protocol: /^https?$/ }).optional(),
  SUMMARY_TOKEN: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
  NOTE_RETENTION_DAYS: z.coerce.number().int().min(1).max(36_500).optional(),
  PGHOST: z.string().optional(),
  PGPORT: z.coerce.number().int().min(1).max(65_535).optional(),
  PGUSER: z.string().optional(),
})

const schema = variables
  .refine((env) => env.EMAIL_GATEWAY_URL === undefined || env.EMAIL_GATEWAY_TOKEN !== undefined, {
    path: ['EMAIL_GATEWAY_TOKEN'],
    message: 'required when EMAIL_GATEWAY_URL is set',
    // Also beside another wrong variable, which would otherwise leave it for the next boot.
    when: () => true,
  })
  .refine((env) => env.SUMMARY_URL === undefined || env.SUMMARY_TOKEN !== undefined, {
    path: ['SUMMARY_TOKEN'],
    message: 'required when SUMMARY_URL is set',
    when: () => true,
  })

/** Throws one line that names every wrong variable and never quotes a value. */
export function parseEnv(source: Readonly<Record<string, string | undefined>>): Env {
  const env = parseVariables(schema, source)
  return {
    port: env.PORT,
    host: env.HOST,
    appEnv: env.APP_ENV,
    version: env.GIT_SHA,
    databaseUrl: withLibpqDefaults(env.DATABASE_URL, {
      ...(env.PGHOST === undefined ? {} : { host: env.PGHOST }),
      ...(env.PGPORT === undefined ? {} : { port: env.PGPORT }),
      ...(env.PGUSER === undefined ? {} : { user: env.PGUSER }),
    }),
    hostLabel: env.HOST_LABEL,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otlpHeaders: env.OTEL_EXPORTER_OTLP_HEADERS,
    tokens: env.API_TOKENS,
    sessionSecret: env.SESSION_SECRET,
    databasePoolMax: env.DATABASE_POOL_MAX,
    jobsPoolMax: env.JOBS_POOL_MAX,
    ...(env.NOTE_RETENTION_DAYS === undefined
      ? {}
      : { noteRetentionDays: env.NOTE_RETENTION_DAYS }),
    ...(env.EMAIL_GATEWAY_URL !== undefined && env.EMAIL_GATEWAY_TOKEN !== undefined
      ? { gateway: { url: env.EMAIL_GATEWAY_URL, token: env.EMAIL_GATEWAY_TOKEN } }
      : {}),
    ...(env.SUMMARY_URL !== undefined && env.SUMMARY_TOKEN !== undefined
      ? { summary: { url: env.SUMMARY_URL, token: env.SUMMARY_TOKEN } }
      : {}),
  }
}
