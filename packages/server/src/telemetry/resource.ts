/** The resource every signal carries: the keys the telemetry contract names, and no detected ones. */
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources'

export type ResourceOptions = {
  /** `service.name` */
  readonly serviceName: string
  /** `service.namespace`: the product */
  readonly namespace: string
  /** `APP_ENV`: exactly `prod` or `dev` */
  readonly appEnv: string
  /** `GIT_SHA`: required in prod; `service.version` is its first seven characters */
  readonly gitSha?: string | undefined
  /** `host.name`: the machine's label; empty leaves it unset */
  readonly hostName: string
}

/** A commit sha, which no placeholder (`local`, `dev`, `unknown`, `latest`, `0.0.0`) is. */
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i

/** Throws one line that names the wrong key and never quotes a value. */
export function telemetryResource(options: ResourceOptions): Resource {
  const { serviceName, namespace, appEnv, gitSha, hostName } = options
  if (!serviceName) throw new Error('telemetry: service.name is required')
  if (!namespace) throw new Error('telemetry: service.namespace is required')
  if (appEnv !== 'prod' && appEnv !== 'dev') {
    throw new Error('telemetry: APP_ENV must be prod or dev')
  }
  if (appEnv === 'prod' && !COMMIT_SHA.test(gitSha ?? '')) {
    throw new Error('telemetry: GIT_SHA must be a commit sha in prod')
  }
  return resourceFromAttributes({
    'service.name': serviceName,
    'service.namespace': namespace,
    'deployment.environment.name': appEnv,
    ...(gitSha ? { 'service.version': gitSha.slice(0, 7) } : {}),
    ...(hostName ? { 'host.name': hostName } : {}),
  })
}
