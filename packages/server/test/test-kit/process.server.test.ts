import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { freePort, runServerProcess, startServerProcess } from '../../src/test-kit/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'basalt-process-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const write = (name: string, source: string) => writeFileSync(join(dir, name), source)

// A server that reports what reached it, and ends 0 on SIGTERM.
write(
  'server.ts',
  `
  const server = Bun.serve({
    port: Number(process.env[process.env.NAMED ?? 'PORT']),
    hostname: '127.0.0.1',
    fetch: (request) => new URL(request.url).pathname === '/health'
      ? Response.json({ env: Object.keys(process.env).sort(), loaded: globalThis.loaded ?? null })
      : new Response(null, { status: 404 }),
  })
  console.log('listening')
  console.error('warned')
  process.on('SIGTERM', () => {
    console.log('drained')
    void server.stop(true).then(() => process.exit(0))
  })
  `,
)
write('preload.ts', `globalThis.loaded = 'preload'`)
write(
  'prefixed.ts',
  `Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1',
    fetch: (request) => new URL(request.url).pathname === '/api/health'
      ? Response.json({ status: 'ok' }) : new Response(null, { status: 404 }) })`,
)
write('broken.ts', `console.log('half way'); console.error('boot failed'); process.exit(3)`)
// Listens never and ignores SIGTERM.
write(
  'stuck.ts',
  `console.log('stuck'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`,
)
// Answers /health and ignores SIGTERM.
write(
  'deaf.ts',
  `
  Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1', fetch: () => new Response() })
  process.on('SIGTERM', () => console.log('ignored'))
  `,
)
write('.env', 'FROM_DOTENV=1')

const message = (failure: unknown) => (failure instanceof Error ? failure.message : '')

test('starts the entry on a free port with only the environment given, and stops it', async () => {
  process.env['FROM_THE_HOST'] = '1'
  const server = await startServerProcess({
    entry: 'server.ts',
    cwd: dir,
    env: { ONLY: '1' },
    preload: ['./preload.ts'],
  })
  try {
    const health = await server.health()
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ env: ['ONLY', 'PORT'], loaded: 'preload' })
    expect(server.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const exit = await server.stop()
    expect(exit).toEqual({ code: 0, stdout: 'listening\ndrained\n', stderr: 'warned\n' })
    expect(server.output()).toEqual({ stdout: exit.stdout, stderr: exit.stderr })
    expect(await server.stop()).toEqual(exit)
  } finally {
    delete process.env['FROM_THE_HOST']
    server.kill()
  }
})

test('hands the port over under another name', async () => {
  const port = await freePort()
  const server = await startServerProcess({
    entry: join(dir, 'server.ts'),
    env: { NAMED: 'APP_PORT' },
    port,
    portVariable: 'APP_PORT',
  })
  try {
    expect(server.base).toBe(`http://127.0.0.1:${port}`)
  } finally {
    server.kill()
  }
})

test('uses a configured health path for readiness and health()', async () => {
  const server = await startServerProcess({
    entry: join(dir, 'prefixed.ts'),
    env: {},
    healthPath: '/api/health',
  })
  try {
    expect((await fetch(`${server.base}/health`)).status).toBe(404)
    expect(await (await server.health()).json()).toEqual({ status: 'ok' })
  } finally {
    server.kill()
  }
})

test('a boot that ends is thrown with what it wrote', async () => {
  const failure = await startServerProcess({ entry: join(dir, 'broken.ts'), env: {} }).catch(
    (cause: unknown) => cause,
  )
  expect(message(failure)).toContain('ended with 3 before /health answered')
  expect(message(failure)).toContain('half way')
  expect(message(failure)).toContain('boot failed')
})

test('a failed boot names the configured health path', async () => {
  const failure = await startServerProcess({
    entry: join(dir, 'broken.ts'),
    env: {},
    healthPath: '/api/health',
  }).catch((cause: unknown) => cause)
  expect(message(failure)).toContain('ended with 3 before /api/health answered')
})

test('a process that never answers is killed and thrown', async () => {
  const failure = await startServerProcess({
    entry: join(dir, 'stuck.ts'),
    env: {},
    timeoutMs: 1000,
  }).catch((cause: unknown) => cause)
  expect(message(failure)).toContain('timed out after 1000 ms waiting for /health')
  expect(message(failure)).toContain('stuck')
})

test('a stop that does not end the process kills it and throws', async () => {
  const server = await startServerProcess({ entry: join(dir, 'deaf.ts'), env: {}, timeoutMs: 1000 })
  const failure = await server.stop().catch((cause: unknown) => cause)
  expect(message(failure)).toContain('waiting for the process to end after SIGTERM')
  expect(message(failure)).toContain('ignored')
  expect(await server.health().catch(() => 'gone')).toBe('gone')
})

test('runs a failing boot to its end', async () => {
  expect(await runServerProcess({ entry: join(dir, 'broken.ts'), env: {} })).toEqual({
    code: 3,
    stdout: 'half way\n',
    stderr: 'boot failed\n',
  })
})

test('a run that does not end is killed and thrown', async () => {
  const failure = await runServerProcess({
    entry: join(dir, 'stuck.ts'),
    env: {},
    timeoutMs: 1000,
  }).catch((cause: unknown) => cause)
  expect(message(failure)).toContain('waiting for the process to end')
})
