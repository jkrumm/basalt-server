/** The resource every signal carries: the contract keys and the SDK's own constants; no detector. */
import { SDK_INFO } from '@opentelemetry/core'
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources'
import { readFileSync } from 'node:fs'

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

/**
 * The version a manifest names; the release writes its tag into the package's own, so an installed copy reports its
 * release. `undefined` where the file is not there, or is another package's (a server that bundles this source): the
 * key is left out, and the server still boots.
 */
export function manifestVersion(manifest: URL): string | undefined {
  try {
    const { name, version } = JSON.parse(readFileSync(manifest, 'utf8')) as {
      name?: unknown
      version?: unknown
    }
    return name === 'basalt-server' && typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

let distro: { version: string | undefined } | undefined
/** Read once, on the first resource. */
function distroVersionOf(): string | undefined {
  distro ??= { version: manifestVersion(new URL('../../package.json', import.meta.url)) }
  return distro.version
}

/** The runtime the process runs on; SDK_INFO says "node" under Bun. */
// Not `Bun.version`: a server on Node compiles this source without Bun's types.
const bun = (globalThis as { Bun?: { version: string } }).Bun
const RUNTIME = bun
  ? { name: 'bun', version: bun.version }
  : { name: 'nodejs', version: process.versions.node }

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
  const version = distroVersionOf()
  return resourceFromAttributes({
    'service.name': serviceName,
    'service.namespace': namespace,
    'deployment.environment.name': appEnv,
    'telemetry.sdk.name': SDK_INFO['telemetry.sdk.name'],
    'telemetry.sdk.language': SDK_INFO['telemetry.sdk.language'],
    'telemetry.sdk.version': SDK_INFO['telemetry.sdk.version'],
    'telemetry.distro.name': 'basalt-server',
    ...(version ? { 'telemetry.distro.version': version } : {}),
    'process.runtime.name': RUNTIME.name,
    'process.runtime.version': RUNTIME.version,
    ...(gitSha ? { 'service.version': gitSha.slice(0, 7) } : {}),
    ...(hostName ? { 'host.name': hostName } : {}),
  })
}
