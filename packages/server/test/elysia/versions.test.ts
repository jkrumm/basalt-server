import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

async function read(path: string): Promise<Record<string, unknown>> {
  const json: unknown = await Bun.file(fileURLToPath(new URL(path, import.meta.url))).json()
  if (typeof json !== 'object' || json === null || Array.isArray(json))
    throw new Error(`${path}: not an object`)
  return Object.fromEntries(Object.entries(json))
}

/** The version a package map pins `name` at. */
const pinned = (map: unknown, name: string) =>
  typeof map === 'object' && map !== null
    ? Object.entries(map).find(([key]) => key === name)?.[1]
    : undefined

const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

test('versions.json is a flat object of exact versions', async () => {
  const versions = await read('../../versions.json')
  expect(Object.keys(versions).toSorted()).toEqual([
    '@effect/opentelemetry',
    '@effect/sql-pg',
    '@elysia/openapi',
    '@opentelemetry/context-async-hooks',
    '@opentelemetry/core',
    '@opentelemetry/exporter-logs-otlp-proto',
    '@opentelemetry/exporter-metrics-otlp-proto',
    '@opentelemetry/exporter-trace-otlp-proto',
    '@opentelemetry/resources',
    '@opentelemetry/sdk-logs',
    '@opentelemetry/sdk-metrics',
    '@opentelemetry/sdk-trace',
    'drizzle-orm',
    'effect',
    'elysia',
    'typebox',
  ])
  for (const version of Object.values(versions)) expect(String(version)).toMatch(EXACT)
})

test('the peer pins, the dev pins and the reference app take the versions the file names', async () => {
  const versions = await read('../../versions.json')
  const manifest = await read('../../package.json')
  const reference = await read('../../../../apps/reference/package.json')
  for (const [name, version] of Object.entries(versions)) {
    expect([name, pinned(manifest['peerDependencies'], name)]).toEqual([name, version])
    expect([name, pinned(manifest['devDependencies'], name)]).toEqual([name, version])
    expect([name, pinned(reference['dependencies'], name)]).toEqual([name, version])
  }
})
