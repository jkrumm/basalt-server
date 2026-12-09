/** The process's configuration, parsed once at boot from the environment object `main.ts` passes in. */
import { parseOtlpHeaders } from 'basalt-server/telemetry'
import { parseTokens, type NamedToken } from 'basalt-server/tokens'
import { z } from 'zod'

export type Env = {
  readonly port: number
  readonly host: string
  readonly appEnv: 'prod' | 'dev'
  /** `GIT_SHA`, what `/health` reports as the version */
  readonly version: string
  readonly databaseUrl: string
  /** sessions of the server's own pool */
  readonly databasePoolMax: number
  /** the service `GET /upstream` asks */
  readonly upstreamUrl: string
  readonly tokens: readonly NamedToken[]
  /** The machine's label in telemetry; empty leaves it unset */
  readonly hostLabel: string
  /** The OTLP base URL; absent sends no telemetry */
  readonly otlpEndpoint: string | undefined
  readonly otlpHeaders: Readonly<Record<string, string>>
}

/** A parser that throws becomes an issue of its variable, so the one line names every wrong variable. */
const parsed = <T>(parse: (value: string) => T) =>
  z.string().transform((value, context) => {
    try {
      return parse(value)
    } catch (error) {
      context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '' })
      return z.NEVER
    }
  })

const schema = z.object({
  PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ENV: z.enum(['prod', 'dev']).default('dev'),
  GIT_SHA: z.string().default('unknown'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(2),
  UPSTREAM_URL: z.url({ protocol: /^https?$/ }),
  API_TOKENS: parsed((value) => parseTokens(value)),
  HOST_LABEL: z.string().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  OTEL_EXPORTER_OTLP_HEADERS: parsed(parseOtlpHeaders).default({}),
})

/** Throws one line that names every wrong variable and never quotes a value. */
export function parseEnv(source: Readonly<Record<string, string | undefined>>): Env {
  // A variable set to nothing counts as unset, so its default applies.
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const result = schema.safeParse(set)
  if (!result.success) {
    throw new Error(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    )
  }
  const env = result.data
  return {
    port: env.PORT,
    host: env.HOST,
    appEnv: env.APP_ENV,
    version: env.GIT_SHA,
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.DATABASE_POOL_MAX,
    upstreamUrl: env.UPSTREAM_URL,
    tokens: env.API_TOKENS,
    hostLabel: env.HOST_LABEL,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otlpHeaders: env.OTEL_EXPORTER_OTLP_HEADERS,
  }
}
