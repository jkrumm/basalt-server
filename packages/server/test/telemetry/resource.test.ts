import { expect, test } from 'bun:test'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'

import { telemetryResource, type ResourceOptions } from '../../src/telemetry/resource.ts'

const options: ResourceOptions = {
  serviceName: 'example-server',
  namespace: 'example',
  appEnv: 'prod',
  gitSha: '0123456789abcdef0123456789abcdef01234567',
  hostName: 'example-host',
}

async function exportedResource(input: ResourceOptions) {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({
    resource: telemetryResource(input),
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  })
  provider.getTracer('test').startSpan('work').end()
  await provider.forceFlush()
  return exporter.getFinishedSpans()[0]?.resource.attributes
}

test('a span carries the contract keys and a version of seven characters', async () => {
  expect(await exportedResource(options)).toEqual({
    'service.name': 'example-server',
    'service.namespace': 'example',
    'service.version': '0123456',
    'deployment.environment.name': 'prod',
    'host.name': 'example-host',
  })
})

test('dev needs no sha, and an empty host label stays unset', async () => {
  const dev = { ...options, appEnv: 'dev', gitSha: undefined, hostName: '' }
  expect(await exportedResource(dev)).toEqual({
    'service.name': 'example-server',
    'service.namespace': 'example',
    'deployment.environment.name': 'dev',
  })
})

test.each([
  ['an APP_ENV of production', { appEnv: 'production' }, 'APP_ENV', 'production'],
  ['a missing namespace', { namespace: '' }, 'service.namespace', 'example'],
  ['a missing service name', { serviceName: '' }, 'service.name', 'example'],
  ['a missing GIT_SHA in prod', { gitSha: undefined }, 'GIT_SHA', 'example'],
  ...['local', 'dev', 'unknown', 'latest', '0.0.0', 'abc12'].map(
    (gitSha) => [`a GIT_SHA of ${gitSha} in prod`, { gitSha }, 'GIT_SHA', ` ${gitSha}`] as const,
  ),
] as const)('%s throws one line that names the key, not the value', (_, wrong, key, value) => {
  let message = ''
  try {
    telemetryResource({ ...options, ...wrong })
  } catch (error) {
    message = error instanceof Error ? error.message : ''
  }
  expect(message).toContain(key)
  expect(message).not.toContain('\n')
  // "dev" is also one of the two allowed values a message may name.
  if (value !== ' dev') expect(message).not.toContain(value)
})
